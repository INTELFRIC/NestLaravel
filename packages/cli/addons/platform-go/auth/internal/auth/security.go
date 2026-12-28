package auth

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base32"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"golang.org/x/crypto/argon2"
)

var raw = base64.RawStdEncoding

// hashPassword uses Argon2id with the OWASP minimum of 19 MiB and 2 passes.
func hashPassword(password string) string {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		panic(err)
	}
	key := argon2.IDKey([]byte(password), salt, 2, 19*1024, 1, 32)
	return fmt.Sprintf("$argon2id$v=19$m=19456,t=2,p=1$%s$%s", raw.EncodeToString(salt), raw.EncodeToString(key))
}

func checkPassword(password, stored string) bool {
	parts := strings.Split(stored, "$")
	if len(parts) != 6 || parts[1] != "argon2id" {
		return false
	}
	var memory, passes uint32
	var threads uint8
	if _, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &memory, &passes, &threads); err != nil {
		return false
	}
	salt, err1 := raw.DecodeString(parts[4])
	want, err2 := raw.DecodeString(parts[5])
	if err1 != nil || err2 != nil || len(want) == 0 {
		return false
	}
	got := argon2.IDKey([]byte(password), salt, passes, memory, threads, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}

var base32NoPad = base32.StdEncoding.WithPadding(base32.NoPadding)

func totpSecret() string {
	bytes := make([]byte, 20)
	if _, err := rand.Read(bytes); err != nil {
		panic(err)
	}
	return base32NoPad.EncodeToString(bytes)
}

// totpCode is RFC 6238 (SHA-1, 6 digits, 30 s): what authenticator apps expect.
func totpCode(secret string, step int64) string {
	key, err := base32NoPad.DecodeString(secret)
	if err != nil {
		return ""
	}
	mac := hmac.New(sha1.New, key)
	_ = binary.Write(mac, binary.BigEndian, step)
	sum := mac.Sum(nil)
	offset := sum[19] & 0x0f
	number := binary.BigEndian.Uint32(sum[offset:offset+4]) & 0x7fffffff
	return fmt.Sprintf("%06d", number%1_000_000)
}

// totpMatch returns the time step the code belongs to (one step of clock drift allowed).
func totpMatch(secret, code string) (int64, bool) {
	now := time.Now().Unix() / 30
	for _, step := range []int64{now, now - 1, now + 1} {
		if subtle.ConstantTimeCompare([]byte(totpCode(secret, step)), []byte(code)) == 1 {
			return step, true
		}
	}
	return 0, false
}

func (s *service) cipher() (cipher.AEAD, error) {
	if len(s.c.AppKey) == 0 {
		return nil, errors.New("APP_KEY is not set")
	}
	key := sha256.Sum256(s.c.AppKey)
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// encrypt protects values that must be read back, such as two-factor secrets.
func (s *service) encrypt(value string) (string, error) {
	gcm, err := s.cipher()
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return raw.EncodeToString(gcm.Seal(nonce, nonce, []byte(value), nil)), nil
}

func (s *service) decrypt(value string) (string, error) {
	gcm, err := s.cipher()
	if err != nil {
		return "", err
	}
	data, err := raw.DecodeString(value)
	if err != nil || len(data) < gcm.NonceSize() {
		return "", errors.New("unreadable secret")
	}
	plain, err := gcm.Open(nil, data[:gcm.NonceSize()], data[gcm.NonceSize():], nil)
	return string(plain), err
}

func otpURL(app, email, secret string) string {
	label := url.PathEscape(app + ":" + email)
	return "otpauth://totp/" + label + "?secret=" + secret + "&issuer=" + url.QueryEscape(app)
}
