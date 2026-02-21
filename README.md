# GitLab Reporter Dashboard

GitLab Reporter Dashboard is built with FastAPI + plain HTML/CSS/JS and can be run with Docker.

The application stores user dashboard settings in `db.sqlite3`. By mounting the database path to your host machine, your data remains available even after Linux restarts.

## Prerequisites (Linux)

- Docker Engine
- Docker Compose Plugin (`docker compose`)

Verify:

```bash
docker --version
docker compose version
```

## Build Docker Image

From the project root:

```bash
docker build -t gitlab-reporter:latest .
```

Optional (to transfer the image to another machine):

```bash
docker save -o gitlab-reporter_latest.tar gitlab-reporter:latest
# On the target machine:
# docker load -i gitlab-reporter_latest.tar
```

## Run the Application with Docker Compose

### 1) Choose a persistent host path for the database

Create a permanent directory on your Linux host (example):

```bash
mkdir -p "$HOME/gitlab-reporter-data"
```

### 2) Start the service with a bind mount

`docker-compose.yml` uses `DATA_DIR` for bind mount.

Run with an explicit host path:

```bash
DATA_DIR="$HOME/gitlab-reporter-data" docker compose up -d
```

Or export `DATA_DIR` in your shell/profile and then run:

```bash
docker compose up -d
```

### 3) Open the application

- `http://127.0.0.1:8080`

## Data Persistence and Auto-Restart

- Database path inside container: `/data/db.sqlite3`
- `/data` is bind-mounted to your host `DATA_DIR`
- Saved settings remain on host storage
- Service uses `restart: unless-stopped`

To ensure the application starts again after Linux reboot, enable Docker daemon at boot:

```bash
sudo systemctl enable --now docker
```

If you later see file permission issues for database files on host:

```bash
sudo chown -R "$USER":"$USER" "$HOME/gitlab-reporter-data"
```

## Common Commands

Show service status:

```bash
docker compose ps
```

Show logs:

```bash
docker compose logs -f
```

Stop services:

```bash
docker compose down
```

Rebuild after code changes:

```bash
docker compose build --no-cache
docker compose up -d
```

## Security Note

In this version, connection info (including token/password if provided by the user) is stored in `db.sqlite3`.

For better security:

- Restrict permissions on `DATA_DIR`
- Use full-disk encryption or other local hardening on shared systems
