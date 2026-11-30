const createForm = document.querySelector("#create-form");
const joinForm = document.querySelector("#join-form");
const homeMessage = document.querySelector("#home-message");
const roomView = document.querySelector("#room-view");
const participantsElement = document.querySelector("#participants");
const roomStatus = document.querySelector("#room-status");
const micButton = document.querySelector("#mic-button");
const micLabel = document.querySelector("#mic-label");
const micIcon = document.querySelector("#mic-icon");
const remoteAudio = document.querySelector("#remote-audio");
const configuredApiBase = document.querySelector('meta[name="api-base-url"]').content.trim().replace(/\/+$/, "");

function apiUrl(path) {
  const base = configuredApiBase || location.origin;
  return new URL(path, `${base}/`).href;
}

const state = {
  roomId: null,
  peerId: null,
  name: null,
  cursor: 0,
  stream: null,
  muted: true,
  peers: new Map(),
  connections: new Map(),
  pendingCandidates: new Map(),
  polling: false,
};

const palette = ["#d8ebc2", "#f3ddc8", "#ddd1e8", "#cce2e5"];

function saveName(name) {
  localStorage.setItem("squadroom-name", name);
}

function readName() {
  return localStorage.getItem("squadroom-name") || "";
}

document.querySelector("#create-name").value = readName();
document.querySelector("#join-name").value = readName();

function showError(message) {
  homeMessage.textContent = message;
}

async function postJson(path, data) {
  const response = await fetch(apiUrl(path), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  return readApiResponse(response);
}

async function readApiResponse(response) {
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    throw new Error(configuredApiBase
      ? "The voice server returned an invalid response."
      : "Live rooms need a Node.js voice server. Configure its URL in the API setting.");
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Something went wrong.");
  return result;
}

function randomRoomId() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => alphabet[byte % alphabet.length]).join("");
}

function renderParticipants() {
  participantsElement.replaceChildren();
  const allPeople = [{ id: state.peerId, name: state.name }, ...state.peers.values()];
  allPeople.forEach((person, index) => {
    const item = document.createElement("div");
    item.className = "participant";
    const avatar = document.createElement("span");
    avatar.className = "participant-avatar";
    avatar.style.backgroundColor = palette[index % palette.length];
    avatar.textContent = person.name.slice(0, 1).toUpperCase();
    const label = document.createElement("span");
    label.className = "participant-name";
    label.textContent = person.name;
    if (person.id === state.peerId) {
      const you = document.createElement("span");
      you.className = "you-tag";
      you.textContent = " (you)";
      label.append(you);
    }
    item.append(avatar, label);
    participantsElement.append(item);
  });
}

function updateRoomStatus(message) {
  roomStatus.innerHTML = "";
  const dot = document.createElement("span");
  dot.className = "status-dot";
  roomStatus.append(dot, document.createTextNode(message));
}

function sendSignal(to, type, payload) {
  return postJson("/api/signal", {
    roomId: state.roomId,
    peerId: state.peerId,
    to,
    type,
    payload,
  });
}

function createPeerConnection(peerId) {
  let connection = state.connections.get(peerId);
  if (connection) return connection;

  connection = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });
  connection.onicecandidate = (event) => {
    if (event.candidate) {
      sendSignal(peerId, "candidate", event.candidate.toJSON()).catch((error) => {
        updateRoomStatus(error.message);
      });
    }
  };
  connection.ontrack = (event) => {
    const [remoteStream] = event.streams;
    if (!remoteAudio.srcObject) remoteAudio.srcObject = remoteStream;
    else if (remoteAudio.srcObject !== remoteStream) {
      const mixedStream = new MediaStream([...remoteAudio.srcObject.getAudioTracks(), ...remoteStream.getAudioTracks()]);
      remoteAudio.srcObject = mixedStream;
    }
    remoteAudio.play().catch(() => {
      updateRoomStatus("Room audio is blocked by your browser. Tap the page and check your sound settings.");
    });
  };
  if (state.stream) {
    for (const track of state.stream.getTracks()) connection.addTrack(track, state.stream);
  }
  state.connections.set(peerId, connection);
  return connection;
}

async function setRemoteDescription(connection, description, peerId) {
  await connection.setRemoteDescription(description);
  const candidates = state.pendingCandidates.get(peerId) || [];
  state.pendingCandidates.delete(peerId);
  for (const candidate of candidates) await connection.addIceCandidate(candidate);
}

async function connectToPeer(peerId) {
  const connection = createPeerConnection(peerId);
  const offer = await connection.createOffer();
  await connection.setLocalDescription(offer);
  await sendSignal(peerId, "offer", connection.localDescription);
}

async function handleSignal(message) {
  if (message.type === "peer-left") {
    state.peers.delete(message.from);
    state.connections.get(message.from)?.close();
    state.connections.delete(message.from);
    renderParticipants();
    return;
  }
  if (message.from === state.peerId) return;

  const connection = createPeerConnection(message.from);
  if (message.type === "offer") {
    await setRemoteDescription(connection, message.payload, message.from);
    const answer = await connection.createAnswer();
    await connection.setLocalDescription(answer);
    await sendSignal(message.from, "answer", connection.localDescription);
  } else if (message.type === "answer") {
    await setRemoteDescription(connection, message.payload, message.from);
  } else if (message.type === "candidate") {
    if (connection.remoteDescription) {
      await connection.addIceCandidate(message.payload);
    } else {
      const candidates = state.pendingCandidates.get(message.from) || [];
      candidates.push(message.payload);
      state.pendingCandidates.set(message.from, candidates);
    }
  }
}

async function pollRoom() {
  if (state.polling || !state.roomId) return;
  const peerId = state.peerId;
  state.polling = true;
  try {
    const query = new URLSearchParams({
      room: state.roomId,
      peer: state.peerId,
      after: String(state.cursor),
    });
    const response = await fetch(apiUrl(`/api/poll?${query}`));
    const result = await readApiResponse(response);
    if (state.peerId !== peerId) return;

    state.cursor = result.cursor;
    const activePeerIds = new Set(result.peers.filter((peer) => peer.id !== state.peerId).map((peer) => peer.id));
    for (const person of result.peers) {
      if (person.id !== state.peerId) state.peers.set(person.id, person);
    }
    for (const [peerId, connection] of state.connections) {
      if (!activePeerIds.has(peerId)) {
        connection.close();
        state.connections.delete(peerId);
        state.peers.delete(peerId);
      }
    }
    renderParticipants();
    for (const message of result.messages) await handleSignal(message);
    updateRoomStatus(state.peers.size ? `${state.peers.size + 1} people in your room` : "You’re here — send the code to your people.");
  } catch (error) {
    updateRoomStatus(error.message);
  } finally {
    if (state.peerId === peerId) {
      state.polling = false;
      if (state.roomId) setTimeout(pollRoom, 1000);
    }
  }
}

async function enterRoom(name, roomId) {
  saveName(name);
  state.roomId = roomId;
  state.peerId = crypto.randomUUID();
  state.name = name;
  state.peers.clear();
  state.connections.clear();
  state.pendingCandidates.clear();
  state.cursor = 0;
  document.querySelector("#room-code").textContent = roomId;
  document.querySelector("#room-title").textContent = `Room ${roomId}`;
  document.querySelector(".action-section").classList.add("hidden");
  roomView.classList.remove("hidden");
  roomView.scrollIntoView({ behavior: "smooth", block: "start" });
  homeMessage.textContent = "";
  renderParticipants();

  try {
    const result = await postJson("/api/join", { roomId, peerId: state.peerId, name });
    for (const peer of result.peers) state.peers.set(peer.id, peer);
    renderParticipants();
    updateRoomStatus("Room is ready. Allow mic access when your browser asks.");
    await startRoomAudio(result);
  } catch (error) {
    updateRoomStatus(error.name === "NotAllowedError" ? "Mic access was blocked. Allow it in your browser settings, then try again." : error.message);
    micLabel.textContent = "Try mic again";
    micButton.disabled = false;
  }
}

async function startRoomAudio(joinResult) {
  const peerId = state.peerId;
  const roomId = state.roomId;
  let newStream = null;
  if (!state.stream) {
    newStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (state.peerId !== peerId) {
      for (const track of newStream.getTracks()) track.stop();
      return;
    }
    state.stream = newStream;
    for (const track of newStream.getAudioTracks()) track.enabled = false;
  }
  let result = joinResult;
  if (!result) {
    result = await postJson("/api/join", { roomId, peerId, name: state.name });
    if (state.peerId !== peerId) {
      await postJson("/api/leave", { roomId, peerId });
      if (newStream) {
        for (const track of newStream.getTracks()) track.stop();
      }
      return;
    }
  }
  state.cursor = result.cursor;
  state.peers.clear();
  for (const peer of result.peers) state.peers.set(peer.id, peer);
  renderParticipants();
  micButton.disabled = false;
  state.muted = true;
  updateMicButton();
  for (const peer of result.peers) connectToPeer(peer.id).catch((error) => updateRoomStatus(error.message));
  pollRoom();
  updateRoomStatus("Your mic is muted. Unmute when you’re ready.");
}

createForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const name = createForm.elements.name.value.trim();
  if (!name) return showError("Add your name to get started.");
  enterRoom(name, randomRoomId());
});

joinForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const name = joinForm.elements.name.value.trim();
  const roomId = joinForm.elements.room.value.trim().toUpperCase();
  if (!name || !roomId) return showError("Add your name and the group code to join.");
  if (!/^[A-Z0-9]{4,8}$/.test(roomId)) return showError("Group codes are 4–8 letters or numbers.");
  enterRoom(name, roomId);
});

joinForm.elements.room.addEventListener("input", (event) => {
  event.target.value = event.target.value.replace(/[^a-z0-9]/gi, "").toUpperCase();
});

micButton.addEventListener("click", async () => {
  if (!state.stream) {
    try {
      await startRoomAudio();
    } catch (error) {
      updateRoomStatus(error.name === "NotAllowedError" ? "Mic access was blocked. Allow it in your browser settings, then try again." : "Couldn’t access a microphone. Check your device and try again.");
      return;
    }
    return;
  }
  state.muted = !state.muted;
  for (const track of state.stream.getAudioTracks()) track.enabled = !state.muted;
  updateMicButton();
});

function updateMicButton() {
  micButton.setAttribute("aria-pressed", String(!state.muted));
  micLabel.textContent = state.muted ? "Unmute mic" : "Mute mic";
  micIcon.textContent = state.muted ? "◉" : "●";
}

document.querySelector("#copy-button").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  const invite = `${location.origin}${location.pathname}?room=${state.roomId}`;
  try {
    await navigator.clipboard.writeText(invite);
    button.textContent = "Copied!";
    setTimeout(() => { button.innerHTML = 'Copy invite <span aria-hidden="true">↗</span>'; }, 1600);
  } catch {
    button.textContent = `Code: ${state.roomId}`;
  }
});

async function leaveRoom(notifyServer = true) {
  const roomId = state.roomId;
  const peerId = state.peerId;
  state.roomId = null;
  state.peerId = null;
  state.polling = false;
  for (const connection of state.connections.values()) connection.close();
  state.connections.clear();
  state.peers.clear();
  if (state.stream) {
    for (const track of state.stream.getTracks()) track.stop();
    state.stream = null;
  }
  remoteAudio.srcObject = null;
  micButton.disabled = true;
  state.muted = true;
  micLabel.textContent = "Connecting mic…";
  micButton.setAttribute("aria-pressed", "false");
  if (notifyServer && roomId && peerId) {
    try {
      await postJson("/api/leave", { roomId, peerId });
    } catch (error) {
      console.error("Could not notify the room that you left:", error);
    }
  }
  roomView.classList.add("hidden");
  document.querySelector(".action-section").classList.remove("hidden");
  renderParticipants();
  document.querySelector(".action-section").scrollIntoView({ behavior: "smooth", block: "start" });
}

document.querySelector("#leave-button").addEventListener("click", () => leaveRoom());

const roomFromInvite = new URLSearchParams(location.search).get("room");
if (roomFromInvite) {
  joinForm.elements.room.value = roomFromInvite.toUpperCase();
  document.querySelector("#join-name").focus();
}
