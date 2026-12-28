package media

import (
	"context"
	"errors"
	"io"
	"net/url"
	"os"
	"path/filepath"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"

	"service/internal/kit"
)

// Disk stores files under keys that the service chooses itself.
type Disk interface {
	Put(ctx context.Context, key string, file io.Reader, size int64, mime string) error
	Get(ctx context.Context, key string) (io.ReadSeekCloser, error)
	Delete(ctx context.Context, key string) error
}

type localDisk struct{ root string }

func (d localDisk) path(key string) string { return filepath.Join(d.root, filepath.FromSlash(key)) }

func (d localDisk) Put(_ context.Context, key string, file io.Reader, _ int64, _ string) error {
	path := d.path(key)
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	out, err := os.Create(path)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, file)
	return errors.Join(err, out.Close())
}

func (d localDisk) Get(_ context.Context, key string) (io.ReadSeekCloser, error) {
	return os.Open(d.path(key))
}

func (d localDisk) Delete(_ context.Context, key string) error {
	if err := os.Remove(d.path(key)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

type s3Disk struct {
	client *minio.Client
	bucket string
}

func (d s3Disk) Put(ctx context.Context, key string, file io.Reader, size int64, mime string) error {
	_, err := d.client.PutObject(ctx, d.bucket, key, file, size, minio.PutObjectOptions{ContentType: mime})
	return err
}

func (d s3Disk) Get(ctx context.Context, key string) (io.ReadSeekCloser, error) {
	return d.client.GetObject(ctx, d.bucket, key, minio.GetObjectOptions{})
}

func (d s3Disk) Delete(ctx context.Context, key string) error {
	return d.client.RemoveObject(ctx, d.bucket, key, minio.RemoveObjectOptions{})
}

// disks builds every disk, so files stay readable after MEDIA_DISK is changed.
func disks() (map[string]Disk, error) {
	all := map[string]Disk{"local": localDisk{kit.Env("MEDIA_ROOT", "storage/app/private")}}
	bucket := kit.Env("AWS_BUCKET", "")
	if bucket == "" {
		return all, nil
	}
	endpoint, secure := "s3.amazonaws.com", true
	if raw := kit.Env("AWS_ENDPOINT", ""); raw != "" {
		parsed, err := url.Parse(raw)
		if err != nil || parsed.Host == "" {
			return nil, errors.New("AWS_ENDPOINT must be a URL")
		}
		endpoint, secure = parsed.Host, parsed.Scheme == "https"
	}
	lookup := minio.BucketLookupAuto
	if kit.Env("AWS_USE_PATH_STYLE_ENDPOINT", "false") == "true" {
		lookup = minio.BucketLookupPath
	}
	client, err := minio.New(endpoint, &minio.Options{
		Creds:  credentials.NewStaticV4(kit.Env("AWS_ACCESS_KEY_ID", ""), kit.Env("AWS_SECRET_ACCESS_KEY", ""), ""),
		Secure: secure, Region: kit.Env("AWS_DEFAULT_REGION", "us-east-1"), BucketLookup: lookup,
	})
	if err != nil {
		return nil, err
	}
	all["s3"] = s3Disk{client, bucket}
	return all, nil
}
