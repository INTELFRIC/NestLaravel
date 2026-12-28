'use client';

import { useCallback, useEffect, useState } from 'react';
import { Card, Status, useAction } from '@/components/ui';
import { call, fileUrl, MEDIA_URL } from '@/lib/platform';

type Media = { id: string; name: string; mime: string; size: number; visibility: 'private' | 'public'; has_thumbnail: boolean; public_url: string | null };
type Page = { data: Media[]; meta: { page: number; last_page: number; total: number } };

const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

function Thumbnail({ file }: { file: Media }) {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!file.has_thumbnail) return;
    let object: string | null = null;
    let gone = false;
    fileUrl(`${MEDIA_URL}/media/${file.id}/thumbnail`)
      .then((u) => {
        if (gone) URL.revokeObjectURL(u);
        else setUrl((object = u));
      })
      .catch(() => {});
    return () => {
      gone = true;
      if (object) URL.revokeObjectURL(object);
    };
  }, [file]);

  // eslint-disable-next-line @next/next/no-img-element -- an object URL, which next/image cannot optimise
  return url ? <img className="thumb" src={url} alt="" /> : <span className="thumb">{file.mime.split('/')[1]?.slice(0, 4).toUpperCase()}</span>;
}

export default function MediaPage() {
  const [list, setList] = useState<Page | null>(null);
  const [page, setPage] = useState(1);
  const [link, setLink] = useState<string | null>(null);
  const { busy, error, done, run, submit } = useAction();

  const load = useCallback(async () => setList(await call<Page>(`${MEDIA_URL}/media?page=${page}`)), [page]);
  useEffect(() => {
    void run(load);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run is recreated on every render
  }, [load]);

  const upload = submit(async (form) => {
    await call(`${MEDIA_URL}/media`, { method: 'POST', body: form });
    await load();
    return 'Uploaded.';
  });

  const download = (file: Media) =>
    run(async () => {
      const url = await fileUrl(`${MEDIA_URL}/media/${file.id}/download`);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = file.name;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    });

  const share = (file: Media) =>
    run(async () => {
      const url = file.public_url ?? (await call<{ data: { url: string } }>(`${MEDIA_URL}/media/${file.id}/signed-url`, { method: 'POST' })).data.url;
      setLink(url);
      return file.public_url ? 'Public link.' : 'This link works for 10 minutes, without signing in.';
    });

  const remove = (file: Media) => {
    if (!window.confirm(`Delete “${file.name}”?`)) return;
    void run(async () => {
      await call(`${MEDIA_URL}/media/${file.id}`, { method: 'DELETE' });
      await load();
      return 'Deleted.';
    });
  };

  return (
    <>
      <h1>Media</h1>
      <Card title="Upload" description="Images, PDFs and documents. HTML and SVG are refused.">
        <form className="inline" onSubmit={upload}>
          <input type="file" name="file" required aria-label="File" />
          <select name="visibility" aria-label="Who can see it" defaultValue="private">
            <option value="private">Private</option>
            <option value="public">Public</option>
          </select>
          <button disabled={busy}>{busy ? 'Working…' : 'Upload'}</button>
        </form>
        {error?.errors.file ? <p className="error">{error.errors.file[0]}</p> : null}
      </Card>

      <Status error={error} done={done} />
      {link ? <input readOnly value={link} aria-label="Share link" onFocus={(e) => e.target.select()} /> : null}

      <Card title="Your files" description={list ? `${list.meta.total} in total` : undefined}>
        {list?.data.length === 0 ? <p className="muted">Nothing here yet.</p> : null}
        <ul className="rows">
          {list?.data.map((file) => (
            <li key={file.id}>
              <Thumbnail file={file} />
              <span className="grow">
                <strong>{file.name}</strong>
                <span className="muted">{size(file.size)} · {file.visibility}</span>
              </span>
              <button type="button" className="link" onClick={() => download(file)}>Download</button>
              <button type="button" className="link" onClick={() => share(file)}>Share</button>
              <button type="button" className="link danger" onClick={() => remove(file)}>Delete</button>
            </li>
          ))}
        </ul>
        {list && list.meta.last_page > 1 ? (
          <p className="pager">
            <button type="button" className="secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
            <span>Page {list.meta.page} of {list.meta.last_page}</span>
            <button type="button" className="secondary" disabled={page >= list.meta.last_page} onClick={() => setPage(page + 1)}>Next</button>
          </p>
        ) : null}
      </Card>
    </>
  );
}
