from __future__ import annotations

import asyncio
import json
import os
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from threading import Lock
from typing import Any
from urllib.parse import quote, urlparse

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, model_validator


DB_PATH = Path(os.getenv("APP_DB_PATH", "db.sqlite3"))
DB_LOCK = Lock()
JSON_SETTINGS_FIELDS = {"repository_addresses", "selected_repositories"}
DEFAULT_SETTINGS: dict[str, Any] = {
    "gitlab_url": "",
    "access_token": "",
    "username": "",
    "password": "",
    "repository_addresses": [],
    "selected_repositories": [],
    "auto_refresh_interval": 60,
    "auto_refresh_enabled": False,
    "connected_name": "",
    "connected_username": "",
    "connected_email": "",
    "connected_avatar_url": "",
    "connected_web_url": "",
}


class GitLabAPIError(Exception):
    def __init__(self, status_code: int, message: str) -> None:
        self.status_code = status_code
        self.message = message
        super().__init__(message)


def get_db_connection() -> sqlite3.Connection:
    connection = sqlite3.connect(DB_PATH)
    connection.row_factory = sqlite3.Row
    return connection


def init_db() -> None:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    with DB_LOCK:
        connection = get_db_connection()
        try:
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS dashboard_settings (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    gitlab_url TEXT NOT NULL DEFAULT '',
                    access_token TEXT NOT NULL DEFAULT '',
                    username TEXT NOT NULL DEFAULT '',
                    password TEXT NOT NULL DEFAULT '',
                    repository_addresses TEXT NOT NULL DEFAULT '[]',
                    selected_repositories TEXT NOT NULL DEFAULT '[]',
                    auto_refresh_interval INTEGER NOT NULL DEFAULT 60,
                    auto_refresh_enabled INTEGER NOT NULL DEFAULT 0,
                    connected_name TEXT NOT NULL DEFAULT '',
                    connected_username TEXT NOT NULL DEFAULT '',
                    connected_email TEXT NOT NULL DEFAULT '',
                    connected_avatar_url TEXT NOT NULL DEFAULT '',
                    connected_web_url TEXT NOT NULL DEFAULT '',
                    updated_at TEXT NOT NULL
                )
                """
            )
            existing = connection.execute("SELECT id FROM dashboard_settings WHERE id = 1").fetchone()
            if not existing:
                connection.execute(
                    """
                    INSERT INTO dashboard_settings (
                        id,
                        gitlab_url,
                        access_token,
                        username,
                        password,
                        repository_addresses,
                        selected_repositories,
                        auto_refresh_interval,
                        auto_refresh_enabled,
                        connected_name,
                        connected_username,
                        connected_email,
                        connected_avatar_url,
                        connected_web_url,
                        updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        1,
                        DEFAULT_SETTINGS["gitlab_url"],
                        DEFAULT_SETTINGS["access_token"],
                        DEFAULT_SETTINGS["username"],
                        DEFAULT_SETTINGS["password"],
                        json.dumps(DEFAULT_SETTINGS["repository_addresses"]),
                        json.dumps(DEFAULT_SETTINGS["selected_repositories"]),
                        DEFAULT_SETTINGS["auto_refresh_interval"],
                        1 if DEFAULT_SETTINGS["auto_refresh_enabled"] else 0,
                        DEFAULT_SETTINGS["connected_name"],
                        DEFAULT_SETTINGS["connected_username"],
                        DEFAULT_SETTINGS["connected_email"],
                        DEFAULT_SETTINGS["connected_avatar_url"],
                        DEFAULT_SETTINGS["connected_web_url"],
                        datetime.now(timezone.utc).isoformat(),
                    ),
                )
            connection.commit()
        finally:
            connection.close()


def row_to_settings(row: sqlite3.Row | None) -> dict[str, Any]:
    if not row:
        return dict(DEFAULT_SETTINGS)

    output: dict[str, Any] = {}
    for key in DEFAULT_SETTINGS:
        value = row[key]
        if key in JSON_SETTINGS_FIELDS:
            try:
                parsed = json.loads(value) if value else []
                output[key] = parsed if isinstance(parsed, list) else []
            except json.JSONDecodeError:
                output[key] = []
        elif key == "auto_refresh_enabled":
            output[key] = bool(value)
        elif key == "auto_refresh_interval":
            output[key] = int(value) if value is not None else 60
        else:
            output[key] = value if value is not None else DEFAULT_SETTINGS[key]
    return output


def get_settings() -> dict[str, Any]:
    with DB_LOCK:
        connection = get_db_connection()
        try:
            row = connection.execute("SELECT * FROM dashboard_settings WHERE id = 1").fetchone()
            return row_to_settings(row)
        finally:
            connection.close()


def update_settings(updates: dict[str, Any]) -> dict[str, Any]:
    current = get_settings()
    merged = {**current, **updates}

    for text_key in {
        "gitlab_url",
        "access_token",
        "username",
        "password",
        "connected_name",
        "connected_username",
        "connected_email",
        "connected_avatar_url",
        "connected_web_url",
    }:
        value = merged.get(text_key)
        merged[text_key] = value if isinstance(value, str) else ("" if value is None else str(value))

    merged["repository_addresses"] = [item for item in (merged.get("repository_addresses") or []) if isinstance(item, str)]
    merged["selected_repositories"] = [item for item in (merged.get("selected_repositories") or []) if isinstance(item, str)]
    try:
        merged["auto_refresh_interval"] = max(5, int(merged.get("auto_refresh_interval") or 60))
    except (TypeError, ValueError):
        merged["auto_refresh_interval"] = 60
    merged["auto_refresh_enabled"] = bool(merged.get("auto_refresh_enabled"))

    with DB_LOCK:
        connection = get_db_connection()
        try:
            connection.execute(
                """
                UPDATE dashboard_settings
                SET
                    gitlab_url = ?,
                    access_token = ?,
                    username = ?,
                    password = ?,
                    repository_addresses = ?,
                    selected_repositories = ?,
                    auto_refresh_interval = ?,
                    auto_refresh_enabled = ?,
                    connected_name = ?,
                    connected_username = ?,
                    connected_email = ?,
                    connected_avatar_url = ?,
                    connected_web_url = ?,
                    updated_at = ?
                WHERE id = 1
                """,
                (
                    merged["gitlab_url"],
                    merged["access_token"],
                    merged["username"],
                    merged["password"],
                    json.dumps(merged["repository_addresses"]),
                    json.dumps(merged["selected_repositories"]),
                    merged["auto_refresh_interval"],
                    1 if merged["auto_refresh_enabled"] else 0,
                    merged["connected_name"],
                    merged["connected_username"],
                    merged["connected_email"],
                    merged["connected_avatar_url"],
                    merged["connected_web_url"],
                    datetime.now(timezone.utc).isoformat(),
                ),
            )
            connection.commit()
        finally:
            connection.close()

    return merged


@dataclass
class GitLabClient:
    base_url: str
    access_token: str | None = None
    username: str | None = None
    password: str | None = None

    def __post_init__(self) -> None:
        self.base_url = self.base_url.rstrip("/")
        self.api_base = f"{self.base_url}/api/v4"

    async def _request(
        self,
        client: httpx.AsyncClient,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
    ) -> Any:
        headers: dict[str, str] = {}
        auth = None
        if self.access_token:
            headers["PRIVATE-TOKEN"] = self.access_token
        else:
            auth = (self.username or "", self.password or "")

        url = f"{self.api_base}{path}"
        response = await client.request(method, url, params=params, headers=headers, auth=auth)

        if response.status_code >= 400:
            message = response.text
            try:
                payload = response.json()
                if isinstance(payload, dict):
                    message = payload.get("message", message)
            except Exception:
                pass
            raise GitLabAPIError(response.status_code, str(message))

        return response.json()

    async def get_current_user(self, client: httpx.AsyncClient) -> dict[str, Any]:
        return await self._request(client, "GET", "/user")

    async def get_project(self, client: httpx.AsyncClient, repo_ref: str) -> dict[str, Any]:
        encoded = quote(repo_ref, safe="")
        return await self._request(client, "GET", f"/projects/{encoded}")

    async def list_open_merge_requests(
        self,
        client: httpx.AsyncClient,
        project_id: int,
    ) -> list[dict[str, Any]]:
        return await self._request(
            client,
            "GET",
            f"/projects/{project_id}/merge_requests",
            params={
                "state": "opened",
                "per_page": 100,
                "order_by": "created_at",
                "sort": "desc",
                "with_merge_status_recheck": True,
            },
        )

    async def get_merge_request(
        self,
        client: httpx.AsyncClient,
        project_id: int,
        iid: int,
    ) -> dict[str, Any]:
        return await self._request(client, "GET", f"/projects/{project_id}/merge_requests/{iid}")

    async def get_merge_request_approvals(
        self,
        client: httpx.AsyncClient,
        project_id: int,
        iid: int,
    ) -> dict[str, Any]:
        return await self._request(client, "GET", f"/projects/{project_id}/merge_requests/{iid}/approvals")

    async def list_merge_request_pipelines(
        self,
        client: httpx.AsyncClient,
        project_id: int,
        iid: int,
    ) -> list[dict[str, Any]]:
        return await self._request(
            client,
            "GET",
            f"/projects/{project_id}/merge_requests/{iid}/pipelines",
            params={"per_page": 5},
        )

    async def list_pipeline_jobs(
        self,
        client: httpx.AsyncClient,
        project_id: int,
        pipeline_id: int,
    ) -> list[dict[str, Any]]:
        return await self._request(
            client,
            "GET",
            f"/projects/{project_id}/pipelines/{pipeline_id}/jobs",
            params={"per_page": 100},
        )


class GitLabCredentials(BaseModel):
    gitlab_url: str = Field(..., description="Self-hosted GitLab URL")
    access_token: str | None = None
    username: str | None = None
    password: str | None = None

    @model_validator(mode="after")
    def validate_auth(self) -> "GitLabCredentials":
        has_token = bool(self.access_token and self.access_token.strip())
        has_basic = bool(self.username and self.password)
        if not has_token and not has_basic:
            raise ValueError("Either access_token or username/password must be provided")
        return self


class ValidateRequest(GitLabCredentials):
    repositories: list[str] = Field(default_factory=list)


class MergeRequestFetchRequest(GitLabCredentials):
    projects: list[str] = Field(default_factory=list)


class SettingsUpdateRequest(BaseModel):
    gitlab_url: str | None = None
    access_token: str | None = None
    username: str | None = None
    password: str | None = None
    repository_addresses: list[str] | None = None
    selected_repositories: list[str] | None = None
    auto_refresh_interval: int | None = None
    auto_refresh_enabled: bool | None = None
    connected_name: str | None = None
    connected_username: str | None = None
    connected_email: str | None = None
    connected_avatar_url: str | None = None
    connected_web_url: str | None = None


FINAL_PIPELINE_STATUSES = {"success", "failed", "canceled", "skipped"}


app = FastAPI(title="GitLab Reporter")
app.mount("/static", StaticFiles(directory="static"), name="static")


@app.on_event("startup")
async def startup_event() -> None:
    init_db()


@app.get("/")
async def index() -> FileResponse:
    return FileResponse("static/index.html")


@app.get("/api/settings")
async def get_dashboard_settings() -> dict[str, Any]:
    return get_settings()


@app.put("/api/settings")
async def save_dashboard_settings(payload: SettingsUpdateRequest) -> dict[str, Any]:
    updates = payload.model_dump(exclude_unset=True)
    return update_settings(updates)


def normalize_repo_ref(repo: str, gitlab_url: str) -> str:
    value = repo.strip()
    if not value:
        raise ValueError("Empty repository reference")

    if value.startswith("http://") or value.startswith("https://"):
        repo_url = urlparse(value)
        base_url = urlparse(gitlab_url)

        if repo_url.netloc and base_url.netloc and repo_url.netloc != base_url.netloc:
            raise ValueError("Repository host does not match GitLab host")

        path = repo_url.path.strip("/")
    else:
        path = value.strip("/")

    if path.endswith(".git"):
        path = path[:-4]

    if "/-/" in path:
        path = path.split("/-/", 1)[0]

    if not path:
        raise ValueError("Invalid repository reference")

    return path


def parse_gitlab_datetime(value: str | None) -> datetime:
    if not value:
        return datetime.min.replace(tzinfo=timezone.utc)

    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return datetime.min.replace(tzinfo=timezone.utc)


async def build_merge_request_item(
    client: GitLabClient,
    http_client: httpx.AsyncClient,
    project_id: int,
    mr: dict[str, Any],
) -> dict[str, Any]:
    iid = mr["iid"]
    approvals_task = client.get_merge_request_approvals(http_client, project_id, iid)
    pipelines_task = client.list_merge_request_pipelines(http_client, project_id, iid)
    details_task = client.get_merge_request(http_client, project_id, iid)
    approvals, pipelines, mr_details = await asyncio.gather(approvals_task, pipelines_task, details_task)

    approved_by = [
        {
            "name": item.get("user", {}).get("name"),
            "username": item.get("user", {}).get("username"),
        }
        for item in approvals.get("approved_by", [])
    ]
    approved = bool(approved_by)

    latest_pipeline = None
    if pipelines:
        latest_pipeline_raw = max(
            pipelines,
            key=lambda pipeline: (
                int(pipeline.get("id") or 0),
                str(pipeline.get("updated_at") or ""),
            ),
        )
        latest_pipeline_id = latest_pipeline_raw.get("id")
        failed_stage = None
        failed_job = None

        if latest_pipeline_id:
            try:
                jobs = await client.list_pipeline_jobs(http_client, project_id, int(latest_pipeline_id))
                failed_jobs = [job for job in jobs if job.get("status") == "failed"]
                if failed_jobs:
                    first_failed = failed_jobs[0]
                    failed_stage = first_failed.get("stage")
                    failed_job = first_failed.get("name")
            except GitLabAPIError:
                failed_stage = None
                failed_job = None

        latest_status = latest_pipeline_raw.get("status")
        latest_pipeline = {
            "id": latest_pipeline_raw.get("id"),
            "status": latest_status,
            "web_url": latest_pipeline_raw.get("web_url"),
            "updated_at": latest_pipeline_raw.get("updated_at"),
            "has_error": latest_status in {"failed", "canceled"},
            "completed": latest_status in FINAL_PIPELINE_STATUSES,
            "failed_stage": failed_stage,
            "failed_job": failed_job,
        }

    detailed_merge_status = mr_details.get("detailed_merge_status")
    merge_status = mr_details.get("merge_status")
    mergeable = False
    if not mr_details.get("draft", False):
        if detailed_merge_status:
            mergeable = detailed_merge_status == "mergeable"
        elif merge_status:
            mergeable = merge_status == "can_be_merged"

    return {
        "id": mr_details.get("id"),
        "iid": iid,
        "title": mr_details.get("title"),
        "author": mr_details.get("author", {}).get("name"),
        "web_url": mr_details.get("web_url"),
        "source_branch": mr_details.get("source_branch"),
        "target_branch": mr_details.get("target_branch"),
        "created_at": mr_details.get("created_at"),
        "updated_at": mr_details.get("updated_at"),
        "draft": mr_details.get("draft", False),
        "mergeable": mergeable,
        "description": mr_details.get("description") or "",
        "approved": approved,
        "approvals_required": approvals.get("approvals_required", 0),
        "approved_by": approved_by,
        "latest_pipeline": latest_pipeline,
    }


@app.post("/api/validate")
async def validate_configuration(payload: ValidateRequest) -> dict[str, Any]:
    client = GitLabClient(
        base_url=payload.gitlab_url,
        access_token=payload.access_token,
        username=payload.username,
        password=payload.password,
    )

    repositories: list[dict[str, Any]] = []
    errors: list[str] = []

    async with httpx.AsyncClient(timeout=30.0) as http_client:
        try:
            user = await client.get_current_user(http_client)
        except GitLabAPIError as exc:
            raise HTTPException(status_code=exc.status_code, detail=f"Authentication failed: {exc.message}")

        for raw_repo in payload.repositories:
            try:
                normalized = normalize_repo_ref(raw_repo, payload.gitlab_url)
                project = await client.get_project(http_client, normalized)
                repositories.append(
                    {
                        "id": project.get("id"),
                        "name": project.get("name"),
                        "path_with_namespace": project.get("path_with_namespace"),
                        "web_url": project.get("web_url"),
                    }
                )
            except (ValueError, GitLabAPIError) as exc:
                errors.append(f"{raw_repo}: {str(exc)}")

    update_settings(
        {
            "gitlab_url": payload.gitlab_url,
            "access_token": payload.access_token or "",
            "username": payload.username or "",
            "password": payload.password or "",
            "repository_addresses": payload.repositories,
            "connected_name": user.get("name") or "",
            "connected_username": user.get("username") or "",
            "connected_email": user.get("email") or "",
            "connected_avatar_url": user.get("avatar_url") or "",
            "connected_web_url": user.get("web_url") or "",
        }
    )

    return {
        "user": {
            "name": user.get("name"),
            "username": user.get("username"),
            "email": user.get("email"),
            "avatar_url": user.get("avatar_url"),
            "web_url": user.get("web_url"),
        },
        "repositories": repositories,
        "errors": errors,
    }


@app.post("/api/merge-requests")
async def get_merge_requests(payload: MergeRequestFetchRequest) -> dict[str, Any]:
    if not payload.projects:
        raise HTTPException(status_code=400, detail="At least one repository must be selected")

    client = GitLabClient(
        base_url=payload.gitlab_url,
        access_token=payload.access_token,
        username=payload.username,
        password=payload.password,
    )

    result: list[dict[str, Any]] = []
    errors: list[str] = []

    async with httpx.AsyncClient(timeout=60.0) as http_client:
        try:
            user = await client.get_current_user(http_client)
        except GitLabAPIError as exc:
            raise HTTPException(status_code=exc.status_code, detail=f"Authentication failed: {exc.message}")

        for repo_ref in payload.projects:
            try:
                project = await client.get_project(http_client, repo_ref)
                open_mrs = await client.list_open_merge_requests(http_client, project["id"])
                mr_items = await asyncio.gather(
                    *(build_merge_request_item(client, http_client, project["id"], mr) for mr in open_mrs)
                )
                mr_items.sort(
                    key=lambda item: parse_gitlab_datetime(item.get("created_at") or item.get("updated_at")),
                    reverse=True,
                )
                result.append(
                    {
                        "id": project.get("id"),
                        "name": project.get("name"),
                        "path_with_namespace": project.get("path_with_namespace"),
                        "web_url": project.get("web_url"),
                        "merge_requests": mr_items,
                    }
                )
            except GitLabAPIError as exc:
                errors.append(f"{repo_ref}: {exc.message}")

    update_settings(
        {
            "gitlab_url": payload.gitlab_url,
            "access_token": payload.access_token or "",
            "username": payload.username or "",
            "password": payload.password or "",
            "selected_repositories": payload.projects,
            "connected_name": user.get("name") or "",
            "connected_username": user.get("username") or "",
            "connected_email": user.get("email") or "",
            "connected_avatar_url": user.get("avatar_url") or "",
            "connected_web_url": user.get("web_url") or "",
        }
    )

    return {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "user": {
            "name": user.get("name"),
            "username": user.get("username"),
            "email": user.get("email"),
            "avatar_url": user.get("avatar_url"),
            "web_url": user.get("web_url"),
        },
        "repositories": result,
        "errors": errors,
    }
