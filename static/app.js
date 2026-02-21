const configForm = document.getElementById("config-form");
const repoPanel = document.getElementById("repo-panel");
const resultsPanel = document.getElementById("results-panel");
const repoList = document.getElementById("repo-list");
const authResult = document.getElementById("auth-result");
const validationErrors = document.getElementById("validation-errors");
const fetchErrors = document.getElementById("fetch-errors");
const refreshBtn = document.getElementById("refresh-btn");
const resultsEl = document.getElementById("results");
const mrTemplate = document.getElementById("mr-template");
const lastUpdate = document.getElementById("last-update");

const userProfile = document.getElementById("user-profile");
const userAvatar = document.getElementById("user-avatar");
const userNameLink = document.getElementById("user-name-link");
const userEmail = document.getElementById("user-email");

const repoAddressList = document.getElementById("repo-address-list");
const repoAddressTemplate = document.getElementById("repo-address-template");
const addRepoBtn = document.getElementById("add-repo-btn");

const autoRefreshSeconds = document.getElementById("auto-refresh-seconds");
const toggleAutoRefreshBtn = document.getElementById("toggle-auto-refresh");
const autoRefreshStatus = document.getElementById("auto-refresh-status");

const themeToggleBtn = document.getElementById("theme-toggle");

const TEHRAN_TIMEZONE = "Asia/Tehran";
const THEME_STORAGE_KEY = "gitlab_reporter_theme";
const PERSIAN_CHAR_PATTERN = /[\u0600-\u06FF]/;
const MARKDOWN_LINK_PATTERN = /\[([^\]]+)\]\(([^)\s]+)\)/g;

const tehranFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: TEHRAN_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

let savedConfig = null;
let autoRefreshTimer = null;
let isFetching = false;
let settingsSaveTimer = null;
let isHydratingSettings = false;
let persistedSelectedRepositories = [];
let persistedAutoRefreshEnabled = false;
let lastConnectedUser = null;

function formatToTehran(value) {
  if (!value) {
    return "-";
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value);
  }

  return tehranFormatter.format(date);
}

function getInitialTheme() {
  const storedTheme = localStorage.getItem(THEME_STORAGE_KEY);
  if (storedTheme === "dark" || storedTheme === "light") {
    return storedTheme;
  }

  const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  return prefersDark ? "dark" : "light";
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  themeToggleBtn.textContent = theme === "dark" ? "Switch to Light mode" : "Switch to Dark mode";
}

function toggleTheme() {
  const currentTheme = document.documentElement.getAttribute("data-theme") || "dark";
  const nextTheme = currentTheme === "dark" ? "light" : "dark";
  localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
  applyTheme(nextTheme);
}

function createRepoAddressRow(initialValue = "") {
  const node = repoAddressTemplate.content.cloneNode(true);
  const wrapper = node.querySelector(".repo-address-item");
  const input = node.querySelector(".repo-address-input");
  const removeBtn = node.querySelector(".remove-repo-btn");

  input.value = initialValue;

  removeBtn.addEventListener("click", () => {
    wrapper.remove();
    if (!repoAddressList.children.length) {
      createRepoAddressRow();
    }
    scheduleSettingsSave();
  });

  repoAddressList.appendChild(node);
}

function getRepositoriesFromInput() {
  return [...repoAddressList.querySelectorAll(".repo-address-input")]
    .map((item) => item.value.trim())
    .filter((item) => item.length > 0);
}

function getAuthPayload() {
  return {
    gitlab_url: document.getElementById("gitlab-url").value.trim(),
    access_token: document.getElementById("access-token").value.trim() || null,
    username: document.getElementById("username").value.trim() || null,
    password: document.getElementById("password").value || null,
  };
}

function renderListErrors(container, errors) {
  container.innerHTML = "";
  errors.forEach((err) => {
    const li = document.createElement("li");
    li.textContent = err;
    container.appendChild(li);
  });
}

function renderUserProfile(user) {
  if (!user || (!user.username && !user.name)) {
    userProfile.hidden = true;
    lastConnectedUser = null;
    return;
  }

  userProfile.hidden = false;
  lastConnectedUser = {
    name: user.name || "",
    username: user.username || "",
    email: user.email || "",
    avatar_url: user.avatar_url || "",
    web_url: user.web_url || "",
  };

  if (lastConnectedUser.avatar_url) {
    userAvatar.hidden = false;
    userAvatar.src = lastConnectedUser.avatar_url;
  } else {
    userAvatar.hidden = true;
    userAvatar.removeAttribute("src");
  }

  userAvatar.alt = `${lastConnectedUser.name || lastConnectedUser.username || "GitLab"} avatar`;
  userNameLink.href = lastConnectedUser.web_url || "#";
  userNameLink.textContent = `${lastConnectedUser.name || "Unknown"} (@${lastConnectedUser.username || "unknown"})`;
  userEmail.textContent = lastConnectedUser.email || "Email is not available";
}

function createRepoOption(repo, checked = true) {
  const wrapper = document.createElement("label");
  wrapper.className = "repo-item";

  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.value = repo.path_with_namespace;
  checkbox.checked = checked;

  const text = document.createElement("span");
  text.textContent = `${repo.name} (${repo.path_with_namespace})`;

  wrapper.appendChild(checkbox);
  wrapper.appendChild(text);
  return wrapper;
}

function selectedRepositories() {
  return [...repoList.querySelectorAll("input[type='checkbox']:checked")].map((checkbox) => checkbox.value);
}

function statusBadge(label, state) {
  const span = document.createElement("span");
  span.className = `badge ${state}`;
  span.textContent = label;
  return span;
}

function pipelineStateClass(status) {
  if (status === "success") return "ok";
  if (status === "failed" || status === "canceled") return "error";
  if (status === "running" || status === "pending") return "warn";
  return "neutral";
}

function renderPipelineInfo(container, latestPipeline) {
  container.innerHTML = "";

  const title = document.createElement("h4");
  title.textContent = "Latest Pipeline";
  container.appendChild(title);

  if (!latestPipeline) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "No pipeline available for this merge request.";
    container.appendChild(empty);
    return;
  }

  const summary = document.createElement("div");
  summary.className = "pipeline-summary";

  summary.appendChild(
    statusBadge(`Status: ${latestPipeline.status || "unknown"}`, pipelineStateClass(latestPipeline.status))
  );
  summary.appendChild(statusBadge(`Completed: ${latestPipeline.completed ? "Yes" : "No"}`, "neutral"));
  summary.appendChild(
    statusBadge(`Has error: ${latestPipeline.has_error ? "Yes" : "No"}`, latestPipeline.has_error ? "error" : "ok")
  );
  summary.appendChild(statusBadge(`Updated: ${formatToTehran(latestPipeline.updated_at)}`, "neutral"));

  if (latestPipeline.has_error && latestPipeline.failed_stage) {
    summary.appendChild(statusBadge(`Failed stage: ${latestPipeline.failed_stage}`, "error"));
  }

  if (latestPipeline.has_error && latestPipeline.failed_job) {
    summary.appendChild(statusBadge(`Failed job: ${latestPipeline.failed_job}`, "error"));
  }

  container.appendChild(summary);

  if (latestPipeline.web_url) {
    const link = document.createElement("a");
    link.className = "pipeline-item";
    link.href = latestPipeline.web_url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = `Open Pipeline #${latestPipeline.id}`;
    container.appendChild(link);
  }
}

function createSafeLink(url) {
  try {
    const parsed = new URL(url, window.location.origin);
    if (parsed.protocol === "javascript:") {
      return null;
    }
    return parsed.href;
  } catch (_error) {
    return null;
  }
}

function appendDescriptionFragments(container, lineText) {
  MARKDOWN_LINK_PATTERN.lastIndex = 0;
  let cursor = 0;
  let match;

  while ((match = MARKDOWN_LINK_PATTERN.exec(lineText)) !== null) {
    if (match.index > cursor) {
      container.appendChild(document.createTextNode(lineText.slice(cursor, match.index)));
    }

    const label = match[1];
    const rawHref = match[2];
    const safeHref = createSafeLink(rawHref);

    if (safeHref) {
      const anchor = document.createElement("a");
      anchor.href = safeHref;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.textContent = label;
      container.appendChild(anchor);
    } else {
      container.appendChild(document.createTextNode(match[0]));
    }

    cursor = MARKDOWN_LINK_PATTERN.lastIndex;
  }

  if (cursor < lineText.length) {
    container.appendChild(document.createTextNode(lineText.slice(cursor)));
  }
}

function renderDescription(container, text) {
  container.innerHTML = "";

  const normalized = text || "";
  if (!normalized.trim()) {
    const empty = document.createElement("div");
    empty.className = "description-line ltr";
    empty.dir = "ltr";
    empty.textContent = "Description is empty.";
    container.appendChild(empty);
    return;
  }

  const lines = normalized.split(/\r?\n/);
  lines.forEach((line) => {
    const hasPersian = PERSIAN_CHAR_PATTERN.test(line);
    const lineNode = document.createElement("div");
    lineNode.className = `description-line ${hasPersian ? "rtl" : "ltr"}`;
    lineNode.dir = hasPersian ? "rtl" : "ltr";
    if (line.length) {
      appendDescriptionFragments(lineNode, line);
    } else {
      lineNode.textContent = "\u00A0";
    }
    container.appendChild(lineNode);
  });
}

function renderMergeRequests(data) {
  resultsEl.innerHTML = "";

  if (data.repositories.length === 0) {
    resultsEl.innerHTML = '<p class="muted">No open merge requests found.</p>';
    return;
  }

  data.repositories.forEach((repo) => {
    const section = document.createElement("section");
    section.className = "repo-section";

    const title = document.createElement("h3");
    title.textContent = `${repo.name} - ${repo.path_with_namespace}`;
    section.appendChild(title);

    if (!repo.merge_requests.length) {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = "No open merge requests in this repository.";
      section.appendChild(empty);
      resultsEl.appendChild(section);
      return;
    }

    const sortedMergeRequests = [...repo.merge_requests].sort((a, b) => {
      const first = Date.parse(a.created_at || "") || 0;
      const second = Date.parse(b.created_at || "") || 0;
      return second - first;
    });

    sortedMergeRequests.forEach((mr) => {
      const node = mrTemplate.content.cloneNode(true);

      const link = node.querySelector(".mr-link");
      link.href = mr.web_url;
      link.textContent = `!${mr.iid} - ${mr.title}`;

      const meta = node.querySelector(".mr-meta");
      meta.textContent = `Author: ${mr.author || "Unknown"} | Created: ${formatToTehran(mr.created_at)} | Updated: ${formatToTehran(mr.updated_at)}`;

      const badges = node.querySelector(".badges");
      badges.appendChild(statusBadge(`Approved: ${mr.approved ? "Yes" : "No"}`, mr.approved ? "ok" : "warn"));
      badges.appendChild(
        statusBadge(
          `Branches: ${mr.source_branch || "unknown"} -> ${mr.target_branch || "unknown"}`,
          "neutral"
        )
      );

      const approvedByText = mr.approved_by.length
        ? mr.approved_by.map((item) => `${item.name || "?"} (@${item.username || "?"})`).join(", ")
        : "No approvals yet";
      badges.appendChild(statusBadge(`Approved by: ${approvedByText}`, "neutral"));

      badges.appendChild(statusBadge(`Mergeable: ${mr.mergeable ? "Yes" : "No"}`, mr.mergeable ? "ok" : "error"));

      const description = node.querySelector(".description");
      renderDescription(description, mr.description);

      const pipelineBox = node.querySelector(".pipeline-box");
      renderPipelineInfo(pipelineBox, mr.latest_pipeline);

      section.appendChild(node);
    });

    resultsEl.appendChild(section);
  });
}

function setAutoRefreshState(active) {
  if (active) {
    toggleAutoRefreshBtn.textContent = "Stop Auto-refresh";
    autoRefreshStatus.textContent = `Auto-refresh is on (every ${autoRefreshSeconds.value} seconds).`;
  } else {
    toggleAutoRefreshBtn.textContent = "Start Auto-refresh";
    autoRefreshStatus.textContent = "Auto-refresh is off.";
  }
}

function collectCurrentSettings() {
  const interval = Number.parseInt(autoRefreshSeconds.value, 10);
  const selectedRepos = selectedRepositories();

  return {
    gitlab_url: document.getElementById("gitlab-url").value.trim(),
    access_token: document.getElementById("access-token").value.trim(),
    username: document.getElementById("username").value.trim(),
    password: document.getElementById("password").value,
    repository_addresses: getRepositoriesFromInput(),
    selected_repositories: selectedRepos.length ? selectedRepos : persistedSelectedRepositories,
    auto_refresh_interval: Number.isNaN(interval) ? 60 : Math.max(interval, 5),
    auto_refresh_enabled: Boolean(autoRefreshTimer),
    connected_name: lastConnectedUser?.name || "",
    connected_username: lastConnectedUser?.username || "",
    connected_email: lastConnectedUser?.email || "",
    connected_avatar_url: lastConnectedUser?.avatar_url || "",
    connected_web_url: lastConnectedUser?.web_url || "",
  };
}

async function saveSettings(settingsOverride = null) {
  const payload = settingsOverride || collectCurrentSettings();

  try {
    const response = await fetch("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      return;
    }

    const stored = await response.json();
    persistedSelectedRepositories = stored.selected_repositories || persistedSelectedRepositories;
    persistedAutoRefreshEnabled = Boolean(stored.auto_refresh_enabled);
  } catch (_error) {
    // Intentionally ignored to avoid blocking user interactions when settings persistence fails.
  }
}

function scheduleSettingsSave() {
  if (isHydratingSettings) {
    return;
  }

  if (settingsSaveTimer) {
    clearTimeout(settingsSaveTimer);
  }

  settingsSaveTimer = setTimeout(() => {
    saveSettings();
  }, 250);
}

function stopAutoRefresh(persist = true) {
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  setAutoRefreshState(false);

  if (persist) {
    scheduleSettingsSave();
  }
}

function startAutoRefresh() {
  if (!savedConfig) {
    throw new Error("Validate your connection before starting auto-refresh.");
  }

  const interval = Number.parseInt(autoRefreshSeconds.value, 10);
  if (Number.isNaN(interval) || interval < 5) {
    throw new Error("Auto-refresh interval must be at least 5 seconds.");
  }

  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
  }

  autoRefreshTimer = setInterval(async () => {
    try {
      await fetchMergeRequests();
    } catch (err) {
      renderListErrors(fetchErrors, [err.message]);
      stopAutoRefresh();
    }
  }, interval * 1000);

  setAutoRefreshState(true);
  scheduleSettingsSave();
}

async function fetchMergeRequests() {
  if (!savedConfig || isFetching) {
    return;
  }

  const projects = selectedRepositories();
  if (!projects.length) {
    throw new Error("Select at least one repository.");
  }

  fetchErrors.innerHTML = "";
  lastUpdate.textContent = "Loading merge requests...";
  isFetching = true;

  try {
    const response = await fetch("/api/merge-requests", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...savedConfig, projects }),
    });

    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.detail || "Failed to fetch merge requests.");
    }

    renderListErrors(fetchErrors, payload.errors || []);
    renderMergeRequests(payload);
    renderUserProfile(payload.user);
    lastUpdate.textContent = `Last update: ${formatToTehran(payload.generated_at)}`;
    resultsPanel.open = true;
    scheduleSettingsSave();
  } finally {
    isFetching = false;
  }
}

function applyLoadedSettings(settings) {
  isHydratingSettings = true;

  document.getElementById("gitlab-url").value = settings.gitlab_url || "";
  document.getElementById("access-token").value = settings.access_token || "";
  document.getElementById("username").value = settings.username || "";
  document.getElementById("password").value = settings.password || "";

  repoAddressList.innerHTML = "";
  const addresses = settings.repository_addresses && settings.repository_addresses.length
    ? settings.repository_addresses
    : [""];
  addresses.forEach((address) => createRepoAddressRow(address));

  autoRefreshSeconds.value = String(settings.auto_refresh_interval || 60);

  persistedSelectedRepositories = settings.selected_repositories || [];
  persistedAutoRefreshEnabled = Boolean(settings.auto_refresh_enabled);

  renderUserProfile({
    name: settings.connected_name || "",
    username: settings.connected_username || "",
    email: settings.connected_email || "",
    avatar_url: settings.connected_avatar_url || "",
    web_url: settings.connected_web_url || "",
  });

  isHydratingSettings = false;
}

async function loadSavedSettings() {
  try {
    const response = await fetch("/api/settings", { method: "GET" });
    if (!response.ok) {
      return;
    }

    const settings = await response.json();
    applyLoadedSettings(settings);
  } catch (_error) {
    if (!repoAddressList.children.length) {
      createRepoAddressRow();
    }
  }
}

addRepoBtn.addEventListener("click", () => {
  createRepoAddressRow();
  scheduleSettingsSave();
});

themeToggleBtn.addEventListener("click", toggleTheme);

repoAddressList.addEventListener("input", (event) => {
  if (event.target.classList.contains("repo-address-input")) {
    scheduleSettingsSave();
  }
});

repoList.addEventListener("change", () => {
  scheduleSettingsSave();
});

["gitlab-url", "access-token", "username", "password", "auto-refresh-seconds"].forEach((fieldId) => {
  const element = document.getElementById(fieldId);
  element.addEventListener("input", scheduleSettingsSave);
});

configForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const shouldResumeAutoRefresh = persistedAutoRefreshEnabled || Boolean(autoRefreshTimer);
  stopAutoRefresh(false);

  validationErrors.innerHTML = "";
  fetchErrors.innerHTML = "";
  authResult.textContent = "Validating...";

  const repositories = getRepositoriesFromInput();
  const config = getAuthPayload();

  try {
    const response = await fetch("/api/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...config, repositories }),
    });

    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.detail || "Validation failed.");
    }

    savedConfig = config;
    authResult.textContent = `Connected as ${payload.user.name || "Unknown"} (@${payload.user.username || "unknown"}).`;
    renderUserProfile(payload.user);
    renderListErrors(validationErrors, payload.errors || []);

    repoList.innerHTML = "";
    payload.repositories.forEach((repo) => {
      const checked =
        persistedSelectedRepositories.length > 0
          ? persistedSelectedRepositories.includes(repo.path_with_namespace)
          : true;
      repoList.appendChild(createRepoOption(repo, checked));
    });

    repoPanel.hidden = payload.repositories.length === 0;
    repoPanel.open = payload.repositories.length > 0;
    resultsEl.innerHTML = "";
    lastUpdate.textContent = "";

    persistedAutoRefreshEnabled = shouldResumeAutoRefresh;
    await saveSettings({
      ...collectCurrentSettings(),
      auto_refresh_enabled: shouldResumeAutoRefresh,
    });

    if (shouldResumeAutoRefresh && selectedRepositories().length > 0) {
      startAutoRefresh();
      await fetchMergeRequests();
    }
  } catch (err) {
    savedConfig = null;
    authResult.textContent = "";
    repoPanel.hidden = true;
    renderListErrors(validationErrors, [err.message]);
  }
});

refreshBtn.addEventListener("click", async () => {
  try {
    await fetchMergeRequests();
  } catch (err) {
    renderListErrors(fetchErrors, [err.message]);
    lastUpdate.textContent = "";
  }
});

toggleAutoRefreshBtn.addEventListener("click", async () => {
  try {
    if (autoRefreshTimer) {
      stopAutoRefresh();
      return;
    }

    startAutoRefresh();
    await fetchMergeRequests();
  } catch (err) {
    renderListErrors(fetchErrors, [err.message]);
    stopAutoRefresh();
  }
});

async function initDashboard() {
  applyTheme(getInitialTheme());
  await loadSavedSettings();

  if (!repoAddressList.children.length) {
    createRepoAddressRow();
  }

  setAutoRefreshState(false);
}

initDashboard();
