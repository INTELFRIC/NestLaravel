package auth

import "testing"

// Secret "12345678901234567890", time 59 s (RFC 6238).
func TestTotpMatchesTheRFCVector(t *testing.T) {
	if got := totpCode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 1); got != "287082" {
		t.Fatalf("got %s", got)
	}
}

func TestPasswords(t *testing.T) {
	stored := hashPassword("correct horse battery")
	if !checkPassword("correct horse battery", stored) || checkPassword("wrong", stored) || checkPassword("x", "") {
		t.Fatal("password check is wrong")
	}
}
