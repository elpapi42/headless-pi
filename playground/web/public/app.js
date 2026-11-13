const $ = (id) => document.getElementById(id);
const state = { harnesses: [], harness: null, conversations: [], conversation: null, cursor: null, source: null, activityCursor: null, ready: false, sending: false, fork: null, retry: null, selection: 0, harnessRequest: 0, conversationRequest: 0, conversationTarget: null, compactTarget: null, destroyTarget: null };
const calls = new Map();
const retained = [];
const renderedCursors = new Set();
let retainedBytes = 0;
const element = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
function showError(error) { $("error").textContent = `${error.code ? error.code + ": " : ""}${error.message}`; $("error").hidden = false; }
function clearError() { $("error").hidden = true; }
async function api(path, data) {
  const response = await fetch("/api/" + path, data === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  const value = await response.json();
  if (!response.ok) throw Object.assign(new Error(value.error?.message ?? "Request failed"), value.error);
  return value;
}
function disconnect() { state.source?.close(); state.source = null; state.ready = false; updateControls(); }
function updateControls() {
  const selected = Boolean(state.harness && state.conversation);
  const running = state.harness?.actual === "running";
  $("new-conversation").disabled = !state.harness || !running;
  $("fork").disabled = !selected || !running;
  $("compact").disabled = !selected || !running;
  $("abort").disabled = !selected || !running;
  $("message").disabled = !state.ready;
  $("send").disabled = !state.ready || state.sending || !$("message").value.trim();
  $("reconnect").hidden = !selected || !running || state.ready;
}
function clearFeed(message = "Loading retained activity.") {
  calls.clear(); retained.length = 0; retainedBytes = 0; renderedCursors.clear(); state.activityCursor=null;
  $("feed").replaceChildren(element("p", "muted list-empty", message));
}
function connectStream() {
  disconnect();
  if (!state.harness || !state.conversation) return;
  const following=state.harness.actual === "running";
  $("stream-status").textContent = "Connecting to live activity…";
  const harness = state.harness.id;
  const conversation = state.conversation.id;
  const source = new EventSource("/api/activity?" + new URLSearchParams({ harness, conversation, ...(state.activityCursor?{after:state.activityCursor}:{from:"start"}), ...(following?{}:{follow:"false"}) }));
  state.source = source;
  source.addEventListener("ready", () => {
    if (state.source !== source) return;
    state.ready = following;
    $("stream-status").textContent = following?"● History and live activity connected":"Loading retained activity from stopped harness";
    updateControls();
  });
  source.addEventListener("activity", (event) => {
    if (state.source !== source) return;
    try {
      const activity = JSON.parse(event.data);
      if (activity.conversationId === conversation && !renderedCursors.has(activity.cursor)) {
        renderActivity(activity);
        state.activityCursor=activity.cursor;
        renderedCursors.add(activity.cursor);
        if(renderedCursors.size>1024) renderedCursors.delete(renderedCursors.values().next().value);
      }
    }
    catch { fail({ message: "Invalid activity received. Reconnect to continue." }); }
  });
  const fail = (error) => {
    if (state.source !== source) return;
    disconnect();
    $("stream-status").textContent = "Disconnected. Reconnect to resume after the last activity.";
    if (error?.message) showError(error);
  };
  source.addEventListener("stream_error", (event) => { try { fail(JSON.parse(event.data)); } catch { fail(); } });
  source.addEventListener("complete", () => {
    if(state.source!==source) return;
    disconnect(); $("stream-status").textContent="Retained history loaded. Harness is stopped.";
  });
  source.onerror = () => fail();
}
function selectConversation(id) {
  state.selection++;
  if (state.conversation?.id !== id) $("message").value = "";
  state.conversation = state.conversations.find((item) => item.id === id) ?? null;
  disconnect(); clearFeed(); renderConversations();
  $("chat-title").textContent = state.conversation ? `Conversation ${id}` : "Choose a conversation.";
  $("chat-model").textContent = state.conversation?.model ?? "Create a conversation to send a message.";
  $("stream-status").textContent = "No conversation selected";
  connectStream(); updateControls();
}
async function loadConversations(preferred, append = false, created) {
  const harness = state.harness?.id;
  if (!harness) return;
  const selection = state.selection;
  const request = ++state.conversationRequest;
  const known = state.conversations.find((item) => item.id === preferred);
  const page = await api("conversations?" + new URLSearchParams({ harness, ...(append && state.cursor ? { cursor: state.cursor } : {}) }));
  if (state.harness?.id !== harness || state.selection !== selection || state.conversationRequest !== request) return;
  const items = append ? [...state.conversations, ...page.items] : [...page.items];
  for (const item of [known, created]) if (item) items.push(item);
  state.conversations = [...new Map(items.map((item) => [item.id, item])).values()];
  state.cursor = page.next;
  renderConversations();
  if (!append) selectConversation(state.conversations.some((item) => item.id === preferred) ? preferred : state.conversations[0]?.id);
}
async function selectHarness(id) {
  state.selection++;
  $("message").value = "";
  disconnect(); state.harness = state.harnesses.find((item) => item.id === id) ?? null;
  state.conversations = []; state.conversation = null; state.cursor = null;
  renderHarnesses(); renderConversations(); renderHarnessDetail();
  selectConversation(undefined);
  if (state.harness) await loadConversations();
}
async function refresh(preferredHarness = state.harness?.id, preferredConversation = state.conversation?.id) {
  const selection = state.selection;
  const request = ++state.harnessRequest;
  let applied = false;
  try {
    const items = await api("harnesses");
    if (state.selection !== selection || state.harnessRequest !== request) return;
    applied = true;
    state.harnesses = items;
    $("daemon-status").textContent = "Daemon connected"; $("daemon-status").classList.add("online");
    const id = items.some((item) => item.id === preferredHarness) ? preferredHarness : items[0]?.id;
    if (id !== state.harness?.id || !state.harness) await selectHarness(id);
    else {
      state.harness = items.find((item) => item.id === id);
      renderHarnesses(); renderHarnessDetail(); await loadConversations(preferredConversation);
    }
  } catch (error) {
    if (state.harnessRequest !== request || (!applied && state.selection !== selection)) return;
    $("daemon-status").textContent = "Daemon unavailable"; $("daemon-status").classList.remove("online");
    disconnect(); $("stream-status").textContent = "Daemon unavailable. Run pid daemon start, then refresh."; showError(error);
  }
}
function renderHarnesses() {
  $("harness-count").textContent = state.harnesses.length;
  $("harnesses").replaceChildren();
  for (const harness of state.harnesses) {
    const button = element("button", "item"); button.setAttribute("aria-current", String(state.harness?.id === harness.id));
    const title = element("span", "item-title", harness.name ?? harness.id);
    if (harness.name) title.append(element("span", "item-id", harness.id));
    const status = element("span", "item-state"); status.append(element("span", "dot " + harness.actual), document.createTextNode(harness.actual));
    button.append(title, element("span", "item-detail", harness.cwd), status); button.title = harness.cwd;
    button.onclick = () => void selectHarness(harness.id).catch(showError);
    $("harnesses").append(button);
  }
  if (!state.harnesses.length) $("harnesses").append(element("p", "list-empty", "No harnesses yet. Use + to start one."));
}
function renderConversations() {
  $("conversations").replaceChildren();
  for (const conversation of state.conversations) {
    const button = element("button", "item"); button.setAttribute("aria-current", String(state.conversation?.id === conversation.id));
    button.append(element("span", "item-title", `Conversation ${conversation.id}`), element("span", "item-detail", conversation.model ?? "No model configured"));
    if (conversation.parent) button.append(element("span", "item-detail", `Fork of ${conversation.parent.conversationId} · entry ${conversation.parent.at}`));
    button.onclick = () => selectConversation(conversation.id);
    $("conversations").append(button);
  }
  if (!state.conversations.length) $("conversations").append(element("p", "list-empty", state.harness ? "No conversations yet." : "Choose a harness first."));
  $("more-conversations").hidden = !state.cursor;
  updateControls();
}
function renderHarnessDetail() {
  const target = $("harness-detail"); target.replaceChildren();
  if (!state.harness) { target.append(element("p", "muted", "Select a harness to get started.")); return; }
  target.append(element("strong", "", state.harness.name ?? state.harness.id), element("p", "directory", state.harness.cwd), element("p", "muted", `Desired: ${state.harness.desired} · Actual: ${state.harness.actual}`));
  if (state.harness.error) target.append(element("p", "danger-text", state.harness.error.message));
  const buttons = element("div", "harness-buttons");
  for (const action of ["start", "stop", "restart", "destroy"]) {
    const button = element("button", action === "destroy" ? "quiet danger-text" : "quiet", action[0].toUpperCase() + action.slice(1));
    button.disabled = action === "start" ? state.harness.actual === "running" : action === "stop" || action === "restart" ? state.harness.actual !== "running" : false;
    button.onclick = () => action === "destroy" ? openDestroy() : void harnessAction(action).catch(showError);
    buttons.append(button);
  }
  target.append(buttons);
}
async function harnessAction(action, id = state.harness.id) {
  clearError();
  await api(`harnesses/${encodeURIComponent(id)}/${action}`, {});
  $("receipt").textContent = `Harness ${id}: ${action} completed.`;
  await refresh();
}
function renderActivity(activity) {
  const feed = $("feed");
  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 100;
  if (!retained.length) feed.replaceChildren();
  const bytes = new TextEncoder().encode(JSON.stringify(activity)).length;
  let node;
  if (bytes > 8 * 1024 * 1024) node = element("p", "muted", `A large ${activity.type} activity was omitted from this temporary view.`);
  else if (["user_message", "assistant_message"].includes(activity.type)) {
    node = element("article", "message " + (activity.type === "user_message" ? "user" : "assistant"));
    node.append(element("div", "role", activity.type === "user_message" ? "User" : "Assistant"), element("div", "body", activity.text));
  } else if (activity.type === "image") {
    node = element("article", "message"); node.append(element("div", "role", `Image · ${activity.source}`));
    if (/^image\/(png|jpeg|gif|webp|avif)$/.test(activity.mimeType)) {
      const image = element("img", "activity-image"); image.src = `data:${activity.mimeType};base64,${activity.base64}`; image.alt = `${activity.source} image`; node.append(image);
    } else node.append(element("p", "muted", `Image format: ${activity.mimeType}`));
  } else {
    node = activity.type === "tool_result" ? calls.get(activity.callId) : null;
    if (!node || !node.isConnected) {
      node = element("details", "activity-card" + (activity.type === "error" ? " error" : ""));
      node.append(element("summary", "", activity.type === "thinking" ? "Thinking" : activity.type === "tool_call" ? `${activity.parentCallId ? "↳ " : ""}${activity.name} · ${activity.callId}` : activity.type === "tool_result" ? `Tool result · ${activity.callId}` : `Error · ${activity.code}`));
      if (activity.type === "tool_call") { node.append(element("pre", "", JSON.stringify(activity.arguments, null, 2))); calls.set(activity.callId, node); }
      else if (activity.type !== "tool_result") node.append(element("pre", "", activity.text ?? activity.message));
    }
    if (activity.type === "tool_result") {
      const result = element("div", "tool-result"); result.append(element("div", "role", activity.error ? `Failed · ${activity.error.code}` : `Result${activity.truncated ? " · truncated" : ""}`), element("pre", "", activity.text ?? activity.error?.message ?? "Completed")); node.append(result);
      if (activity.error) node.classList.add("error");
    }
  }
  if (!node.isConnected) feed.append(node);
  const previous = retained.findIndex((item) => item.node === node);
  let combinedBytes = bytes;
  if (previous !== -1) {
    const old = retained.splice(previous, 1)[0];
    retainedBytes -= old.bytes;
    combinedBytes += old.bytes;
  }
  if (combinedBytes > 8 * 1024 * 1024) {
    node.remove();
    node = element("p", "muted", "A large activity card was omitted from this temporary view.");
    feed.append(node);
    combinedBytes = 128;
  }
  retained.push({ node, bytes: combinedBytes }); retainedBytes += combinedBytes;
  let trimmed = false;
  while (retained.length > 250 || retainedBytes > 8 * 1024 * 1024) {
    const old = retained.shift(); retainedBytes -= old.bytes; old.node.remove(); trimmed = true;
  }
  for (const [id, card] of calls) if (!card.isConnected) calls.delete(id);
  if (trimmed) $("stream-status").textContent = "● Live · older activity trimmed from this temporary view";
  if (nearBottom) feed.scrollTop = feed.scrollHeight;
}
async function submitForm(form, action) {
  const button = form.querySelector("button.primary, button.danger"); button.disabled = true; clearError();
  const previousError = form.querySelector(".dialog-error");
  if (previousError) previousError.hidden = true;
  try { await action(); form.closest("dialog").close(); }
  catch (error) {
    let message = form.querySelector(".dialog-error");
    if (!message) { message = element("p", "dialog-error"); message.setAttribute("role", "alert"); form.append(message); }
    message.textContent = `${error.code ? error.code + ": " : ""}${error.message}`;
    message.hidden = false;
  }
  finally { button.disabled = false; }
}
$("new-harness").onclick = () => $("harness-dialog").showModal();
$("harness-form").onsubmit = (event) => { event.preventDefault(); void submitForm(event.currentTarget, async () => {
  const selection = state.selection;
  const result = await api("harnesses", { path: $("harness-path").value.trim(), name: $("harness-name").value.trim() || undefined });
  await refresh(state.selection === selection ? result.id : state.harness?.id); $("harness-form").reset();
}); };
function openConversation(fork = false) {
  state.fork = fork ? { ...state.conversation } : null;
  state.conversationTarget = { harness: state.harness.id, fork: state.fork };
  $("conversation-dialog-title").textContent = fork ? `Fork conversation ${state.fork.id}` : "New conversation";
  $("conversation-hint").textContent = `Harness: ${state.harness.name ?? state.harness.id}`;
  $("model").required = !fork; $("model").value = fork ? "" : state.conversation?.model ?? "";
  $("model-note").textContent = fork ? "optional, inherits source model" : "provider/model";
  $("fork-fields").hidden = !fork; $("fork-at").value = "";
  $("create-conversation").textContent = fork ? "Create fork" : "Create conversation";
  $("conversation-dialog").showModal();
}
$("new-conversation").onclick = () => openConversation();
$("fork").onclick = () => openConversation(true);
$("conversation-form").onsubmit = (event) => { event.preventDefault(); void submitForm(event.currentTarget, async () => {
  const { harness, fork } = state.conversationTarget;
  const selection = state.selection;
  const result = await api("conversations", { harness, ...($("model").value.trim() ? { model: $("model").value.trim() } : {}), ...(fork ? { fork: fork.id, ...($("fork-at").value ? { at: Number($("fork-at").value) } : {}) } : {}) });
  if (state.harness?.id === harness) await loadConversations(state.selection === selection ? result.id : state.conversation?.id, false, result);
}); };
$("compact").onclick = () => { state.compactTarget = { harness: state.harness.id, conversation: state.conversation.id }; $("compact-dialog").showModal(); };
$("compact-form").onsubmit = (event) => { event.preventDefault(); void submitForm(event.currentTarget, async () => {
  const result = await api("compact", { ...state.compactTarget, instructions: $("instructions").value.trim() || undefined });
  $("receipt").textContent = `Compaction ${result.taskId}: ${result.outcome?.status ?? "accepted"}.`;
}); };
$("abort").onclick = async () => {
  try { clearError(); const harness = state.harness.id; const conversation = state.conversation.id; await api("abort", { harness, conversation }); $("receipt").textContent = `Harness ${harness}, conversation ${conversation}: abort completed.`; }
  catch (error) { showError(error); }
};
function openDestroy() {
  state.destroyTarget = state.harness.id;
  $("destroy-label").textContent = `Type ${state.harness.id} to confirm destruction`;
  $("destroy-confirm").value = ""; $("destroy-confirm").setCustomValidity(""); $("destroy-dialog").showModal();
}
$("destroy-form").onsubmit = (event) => { event.preventDefault();
  const input = $("destroy-confirm"); input.setCustomValidity(input.value === state.destroyTarget ? "" : "Enter the exact harness ID.");
  if (!input.reportValidity()) return;
  void submitForm(event.currentTarget, () => harnessAction("destroy", state.destroyTarget));
};
$("destroy-confirm").oninput = () => $("destroy-confirm").setCustomValidity("");
$("composer").onsubmit = async (event) => {
  event.preventDefault(); if (!state.ready || state.sending || !$("message").value.trim()) return;
  const harness = state.harness.id; const conversation = state.conversation.id;
  const message = $("message").value.trim(); const whenBusy = $("delivery").value;
  const key = JSON.stringify([harness, conversation, message, whenBusy]);
  const requestId = state.retry?.key === key ? state.retry.id : crypto.randomUUID();
  state.sending = true; clearError(); updateControls();
  try {
    const result = await api("send", { harness, conversation, message, whenBusy, requestId });
    if (state.retry?.key === key) state.retry = null;
    if (state.harness?.id === harness && state.conversation?.id === conversation && $("message").value.trim() === message) $("message").value = "";
    $("receipt").textContent = `Harness ${harness} · conversation ${conversation} · submission ${result.submissionId} accepted.`;
  } catch (error) {
    // HTTP can lose its reply after the daemon has admitted the message.
    state.retry = { key, id: requestId };
    showError(error);
  } finally { state.sending = false; updateControls(); }
};
$("message").oninput = updateControls;
$("message").onkeydown = (event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); $("composer").requestSubmit(); } };
$("refresh").onclick = () => { clearError(); void refresh(); };
$("reconnect").onclick = () => { clearError(); connectStream(); };
$("more-conversations").onclick = () => void loadConversations(undefined, true).catch(showError);
for (const button of document.querySelectorAll(".close-dialog")) button.onclick = () => button.closest("dialog").close();
window.addEventListener("pagehide", disconnect);
void refresh();
