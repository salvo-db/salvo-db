const maxValueBytes = 1024 * 1024;
const statusElement = document.querySelector("#service-status");
const entryCountElement = document.querySelector("#entry-count");
const fileSizeElement = document.querySelector("#file-size");
const keyInput = document.querySelector("#record-key");
const valueInput = document.querySelector("#record-value");
const valueSizeElement = document.querySelector("#value-size");
const etagDisplay = document.querySelector("#etag-display");
const etagValue = document.querySelector("#etag-value");
const messageElement = document.querySelector("#operation-message");
const overwriteConfirmation = document.querySelector("#overwrite-confirmation");
const overwriteMessage = document.querySelector("#overwrite-title");
const confirmOverwriteButton = document.querySelector("#confirm-overwrite");
const keysListElement = document.querySelector("#keys-list");
const keyCountElement = document.querySelector("#key-count");
const actionButtons = [
  document.querySelector("#read-button"),
  document.querySelector("#write-button"),
  document.querySelector("#delete-button"),
];
let pendingOverwrite;
let lastEtag = null;  // ETag captured from the most recent READ of the current key

function showMessage(message, state = "") {
  messageElement.textContent = message;
  messageElement.dataset.state = state;
}

function selectedKey() {
  const key = keyInput.value;
  if (key.length === 0) {
    keyInput.focus();
    showMessage("Enter a key first.", "error");
    return undefined;
  }
  return key;
}

function recordUrl(key) {
  return `/v1/kv/${encodeURIComponent(key)}`;
}

function getToken() {
  try {
    return localStorage.getItem("salvo-db-token");
  } catch {
    return null;
  }
}

function renderAuthUi() {
  const token = getToken();
  const container = document.querySelector("#topbar-auth");
  if (!container) return;
  if (token) {
    container.innerHTML =
      '<a class="topbar-btn" href="javascript:void(0)" id="logout-button">Log out</a>';
    document.querySelector("#logout-button").addEventListener("click", (event) => {
      event.preventDefault();
      try { localStorage.removeItem("salvo-db-token"); } catch { }
      window.location.href = "/";
    });
  } else {
    container.innerHTML =
      '<a class="topbar-btn" href="login.html">Log in</a>' +
      '<a class="topbar-btn topbar-btn-primary" href="signup.html">Sign up</a>';
  }
}

async function apiRequest(path, options) {
  const token = getToken();
  const headers = {
    ...(token ? { authorization: "Bearer " + token } : {}),
    ...(options?.headers ?? {}),
  };
  const response = await fetch(path, {
    cache: "no-store",
    ...options,
    headers,
  });
  if (!response.ok) {
    let message = `Request failed (${response.status}).`;
    try {
      const body = await response.json();
      message = body.error?.message ?? message;
    } catch {
      message = response.statusText || message;
    }
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return response;
}

function formatBytes(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function dismissOverwrite() {
  pendingOverwrite = undefined;
  overwriteConfirmation.hidden = true;
}

function requestOverwriteConfirmation(key, value, byteLength) {
  pendingOverwrite = { key, value, byteLength };
  overwriteMessage.textContent = `The key "${key}" already has a value.`;
  overwriteConfirmation.hidden = false;
  confirmOverwriteButton.focus();
}

async function loadKeys() {
  keyCountElement.textContent = "Loading keys…";
  try {
    const response = await apiRequest("/v1/keys");
    const data = await response.json();
    const keys = data.keys ?? [];
    keyCountElement.textContent = `${keys.length} key${keys.length !== 1 ? "s" : ""} in database`;
    if (keys.length === 0) {
      keysListElement.innerHTML = '<p class="small-note">No keys yet. Write your first key above.</p>';
      return;
    }
    keysListElement.innerHTML = keys
      .map((key) => `<span class="key-chip" data-key="${escapeHtml(key)}">${escapeHtml(key)}</span>`)
      .join("");
    keysListElement.querySelectorAll(".key-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        keyInput.value = chip.dataset.key;
        dismissOverwrite();
        lastEtag = null;
        etagDisplay.hidden = true;
        void document.querySelector("#read-button").click();
      });
    });
  } catch (error) {
    keyCountElement.textContent = "Failed to load keys";
    keysListElement.innerHTML = `<p class="small-note error">${escapeHtml(error instanceof Error ? error.message : String(error))}</p>`;
  }
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

async function refreshStatus() {
  statusElement.textContent = "Checking";
  statusElement.dataset.state = "";
  try {
    const [healthResponse, statsResponse] = await Promise.all([
      apiRequest("/v1/health"),
      apiRequest("/v1/stats"),
    ]);
    const [health, stats] = await Promise.all([
      healthResponse.json(),
      statsResponse.json(),
    ]);
    statusElement.textContent = health.status === "ok" ? "Connected" : "Unavailable";
    statusElement.dataset.state = health.status === "ok" ? "ok" : "error";
    entryCountElement.textContent = new Intl.NumberFormat().format(stats.entries);
    fileSizeElement.textContent = formatBytes(stats.databaseBytes);
    await loadKeys();
  } catch {
    statusElement.textContent = "Unavailable";
    statusElement.dataset.state = "error";
    entryCountElement.textContent = "—";
    fileSizeElement.textContent = "—";
  }
}

async function withBusyButtons(operation) {
  for (const button of actionButtons) {
    button.disabled = true;
  }
  try {
    await operation();
  } catch (error) {
    showMessage(error instanceof Error ? error.message : String(error), "error");
  } finally {
    for (const button of actionButtons) {
      button.disabled = false;
    }
  }
}

document.querySelector("#read-button").addEventListener("click", () => {
  dismissOverwrite();
  const key = selectedKey();
  if (key === undefined) {
    return;
  }
  void withBusyButtons(async () => {
    const response = await apiRequest(recordUrl(key));
    const text = await response.text();
    valueInput.value = text;
    const etag = response.headers.get("etag");
    if (etag) {
      lastEtag = etag;
      etagValue.textContent = etag;
      etagDisplay.hidden = false;
    } else {
      lastEtag = null;
      etagDisplay.hidden = true;
    }
    showMessage(`Loaded "${key}".`, "success");
    updateValueSize();
  });
});

document.querySelector("#write-button").addEventListener("click", () => {
  const key = selectedKey();
  if (key === undefined) {
    return;
  }
  const value = valueInput.value;
  const byteLength = new TextEncoder().encode(value).byteLength;
  if (byteLength > maxValueBytes) {
    showMessage("Values must be 1 MiB or smaller.", "error");
    return;
  }
  void withBusyButtons(async () => {
    const headers = { "content-type": "application/octet-stream" };
    if (lastEtag !== null) {
      // Optimistic concurrency: only write if the value is unchanged since we read it
      headers["if-match"] = lastEtag;
    } else {
      headers["if-none-match"] = "*";
    }
    try {
      await apiRequest(recordUrl(key), {
        method: "PUT",
        headers,
        body: value,
      });
    } catch (error) {
      if (error instanceof Error && error.status === 412) {
        if (error.message && error.message.includes("precondition")) {
          showMessage("The value changed since you read it. Reload the key and try again.", "error");
          return;
        }
        requestOverwriteConfirmation(key, value, byteLength);
        return;
      }
      throw error;
    }
    lastEtag = null;
    showMessage(`Wrote "${key}" (${formatBytes(byteLength)}).`, "success");
    await refreshStatus();
  });
});

document.querySelector("#delete-button").addEventListener("click", () => {
  dismissOverwrite();
  const key = selectedKey();
  if (key === undefined || !window.confirm(`Delete "${key}" from this database?`)) {
    return;
  }
  void withBusyButtons(async () => {
    await apiRequest(recordUrl(key), { method: "DELETE" });
    lastEtag = null;
    etagDisplay.hidden = true;
    showMessage(`Deleted "${key}".`, "success");
    await refreshStatus();
  });
});

confirmOverwriteButton.addEventListener("click", () => {
  const overwrite = pendingOverwrite;
  if (overwrite === undefined) {
    return;
  }
  dismissOverwrite();
  void withBusyButtons(async () => {
    const headers = { "content-type": "application/octet-stream" };
    if (lastEtag !== null) {
      headers["if-match"] = lastEtag;
    }
    try {
      await apiRequest(recordUrl(overwrite.key), {
        method: "PUT",
        headers,
        body: overwrite.value,
      });
    } catch (error) {
      if (error instanceof Error && error.status === 412 && error.message && error.message.includes("precondition")) {
        showMessage("The value changed since you read it. Reload the key and try again.", "error");
        return;
      }
      throw error;
    }
    lastEtag = null;
    showMessage(
      `Replaced "${overwrite.key}" (${formatBytes(overwrite.byteLength)}).`,
      "success",
    );
    await refreshStatus();
  });
});

document.querySelector("#cancel-overwrite").addEventListener("click", () => {
  dismissOverwrite();
  showMessage("No changes made.", "success");
});

document.querySelector("#refresh-button").addEventListener("click", () => {
  void refreshStatus();
});

keyInput.addEventListener("input", () => {
  dismissOverwrite();
  lastEtag = null;
  etagDisplay.hidden = true;
});
valueInput.addEventListener("input", () => {
  dismissOverwrite();
  updateValueSize();
});

function updateValueSize() {
  const byteLength = new TextEncoder().encode(valueInput.value).byteLength;
  valueSizeElement.textContent = `${formatBytes(byteLength)} / 1 MiB`;
  valueSizeElement.dataset.state = byteLength > maxValueBytes ? "error" : "";
}

void renderAuthUi();
void refreshStatus();
window.setInterval(() => void refreshStatus(), 15_000);
