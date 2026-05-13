const POLL_INTERVAL_MS = 5000;

const messageList = document.querySelector("#messageList");
const statusText = document.querySelector("#statusText");
const connectionDot = document.querySelector("#connectionDot");
const refreshButton = document.querySelector("#refreshButton");
const template = document.querySelector("#messageCardTemplate");

let pollTimer;
let isLoading = false;

function pick(source, keys, fallback = "") {
  for (const key of keys) {
    if (source && source[key] !== undefined && source[key] !== null) {
      return source[key];
    }
  }
  return fallback;
}

function normalizePendingMessage(raw) {
  return {
    id: pick(raw, ["id", "_id", "messageId", "pendingId"]),
    contact: pick(raw, ["contact", "contactName", "name", "from"], "Unknown contact"),
    message: pick(raw, ["message", "incomingMessage", "text", "body"], ""),
    draft: pick(raw, ["draft", "draftReply", "reply", "aiReply", "aiDraft"], ""),
    timestamp: pick(raw, ["timestamp", "createdAt", "time", "receivedAt"], ""),
  };
}

function formatTimestamp(value) {
  if (!value) return "No timestamp";

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);

  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function setStatus(message, state = "loading") {
  statusText.textContent = message;
  connectionDot.className = `status-dot ${state}`;
}

function setCardBusy(card, isBusy) {
  const controls = card.querySelectorAll("button, textarea");
  controls.forEach((control) => {
    control.disabled = isBusy;
  });
  card.classList.toggle("is-busy", isBusy);
}

async function postAction(endpoint, body) {
  const options = { method: "POST" };

  if (body !== undefined) {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(body);
  }

  const response = await fetch(endpoint, options);
  if (!response.ok) {
    throw new Error(`Request failed with ${response.status}`);
  }

  return response;
}

function removeCard(card) {
  card.remove();
  if (!messageList.children.length) {
    renderEmptyState();
  }
}

function renderEmptyState() {
  messageList.innerHTML = `
    <div class="empty-state">
      <h2>No pending messages</h2>
      <p>New AI-drafted replies will appear here automatically.</p>
    </div>
  `;
}

function renderErrorState(error) {
  messageList.innerHTML = `
    <div class="empty-state error-state">
      <h2>Could not load queue</h2>
      <p>${error.message}</p>
    </div>
  `;
}

function renderMessages(messages) {
  messageList.innerHTML = "";

  if (!messages.length) {
    renderEmptyState();
    return;
  }

  const fragment = document.createDocumentFragment();

  messages.forEach((rawMessage) => {
    const message = normalizePendingMessage(rawMessage);
    const card = template.content.firstElementChild.cloneNode(true);
    const textarea = card.querySelector(".edit-textarea");
    const editForm = card.querySelector(".edit-form");
    const draftReply = card.querySelector(".draft-reply");

    card.dataset.id = message.id;
    card.querySelector(".contact-name").textContent = message.contact;
    card.querySelector(".incoming-message").textContent = message.message || "No message text provided.";
    draftReply.textContent = message.draft || "No draft reply provided.";
    textarea.value = message.draft;

    const timestamp = card.querySelector(".timestamp");
    timestamp.textContent = formatTimestamp(message.timestamp);
    const timestampDate = new Date(message.timestamp);
    if (!Number.isNaN(timestampDate.getTime())) {
      timestamp.dateTime = timestampDate.toISOString();
    }

    card.querySelector(".approve-button").addEventListener("click", async () => {
      await handleCardAction(card, () => postAction(`/approve/${encodeURIComponent(message.id)}`));
    });

    card.querySelector(".reject-button").addEventListener("click", async () => {
      await handleCardAction(card, () => postAction(`/reject/${encodeURIComponent(message.id)}`));
    });

    card.querySelector(".edit-button").addEventListener("click", () => {
      draftReply.hidden = true;
      editForm.hidden = false;
      textarea.focus();
    });

    card.querySelector(".cancel-edit").addEventListener("click", () => {
      textarea.value = message.draft;
      editForm.hidden = true;
      draftReply.hidden = false;
    });

    editForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const editedReply = textarea.value.trim();
      if (!editedReply) {
        textarea.focus();
        return;
      }

      try {
        setCardBusy(card, true);
        await postAction(`/edit/${encodeURIComponent(message.id)}`, { reply: editedReply });
        message.draft = editedReply;
        draftReply.textContent = editedReply;
        editForm.hidden = true;
        draftReply.hidden = false;
        setStatus("Edit saved.", "success");
      } catch (error) {
        setStatus(error.message, "error");
      } finally {
        setCardBusy(card, false);
      }
    });

    fragment.append(card);
  });

  messageList.append(fragment);
}

async function handleCardAction(card, action) {
  try {
    setCardBusy(card, true);
    await action();
    removeCard(card);
    setStatus("Queue updated.", "success");
  } catch (error) {
    setStatus(error.message, "error");
    setCardBusy(card, false);
  }
}

async function loadPendingMessages() {
  if (isLoading) return;
  isLoading = true;
  refreshButton.disabled = true;

  try {
    const response = await fetch("/pending", { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`GET /pending failed with ${response.status}`);
    }

    const payload = await response.json();
    const pendingMessages = Array.isArray(payload) ? payload : payload.pending || payload.messages || [];

    renderMessages(pendingMessages);
    setStatus(`Showing ${pendingMessages.length} pending message${pendingMessages.length === 1 ? "" : "s"}.`, "success");
  } catch (error) {
    renderErrorState(error);
    setStatus(error.message, "error");
  } finally {
    refreshButton.disabled = false;
    isLoading = false;
  }
}

refreshButton.addEventListener("click", loadPendingMessages);

loadPendingMessages();
pollTimer = window.setInterval(loadPendingMessages, POLL_INTERVAL_MS);
window.addEventListener("beforeunload", () => window.clearInterval(pollTimer));
