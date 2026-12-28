# {{name}}

A [NestLaravel](https://nestlaravel.intelfric.com) workspace with a **Laravel {{label}}** gateway (beta), managed by **Nx**.

```
apps/api                  Laravel {{label}} app with Inertia + React (port 8000)
infrastructure/docker/    Production Dockerfile
```

## Everyday commands

```bash
npx nestlaravel dev       # start the database and Redis (Docker), migrate, serve with reload
npx nestlaravel test      # needs the database to be running
npx nestlaravel lint
npx nestlaravel build     # production Docker image
npx nestlaravel doctor    # verify your machine
```

Inside `apps/api`, `laravel <command>` works as usual (`laravel route:list`, `laravel migrate`).
Framework docs: https://laravel.com/{{backend}}/docs. Node.js {{node}} is required.

## Ready-made services

`npx nestlaravel add auth media notifications` adds them (Docker), written in {{label}}, with a client in `apps/api`.

## Microservices

`npx nestlaravel generate service stock` creates a {{label}} service behind the gateway in `apps/api`, at
`/api/v1/stock`. The auth service signs users in.

## What differs from the PHP backend

The event generators, multi-tenancy package, `production:check` and Next.js portals are PHP only.

## Security notes

* `.env` files are git-ignored and hold generated secrets. Never commit them.
* Set `APP_URL` to your public URL before deploying: production answers only that host.
