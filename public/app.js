/**
 * Safety Zone Alert System - Frontend Controller
 *
 * Handles webcam / uploaded video playback, polygon danger zone drawing,
 * periodic frame inference against /api/detect (3 FPS), audio/vibration alerts
 * with a 5-second cooldown, and localStorage event persistence.
 */

(() => {
  "use strict";

  // Configuration constants
  const DETECT_INTERVAL_MS = 333; // ~3 frames per second
  const ALERT_COOLDOWN_MS = 5000; // 5 seconds between logged alerts and alarms
  const MAX_FRAME_WIDTH = 640;    // Downscale frame width sent to backend
  const MAX_EVENTS = 30;          // Maximum events stored in localStorage
  const STORAGE_KEY = "safetyzone_events_v1";

  // Colors matching the CSS palette
  const COLOR_ALERT = "#c0392b";
  const COLOR_BOX_SAFE = "#f2f2f0";
  const COLOR_TEXT_DARK = "#1a1a1a";

  // DOM elements
  const video = document.getElementById("video");
  const overlay = document.getElementById("overlay");
  const viewport = document.getElementById("viewport");
  const placeholder = document.getElementById("viewport-placeholder");

  const btnStartSystem = document.getElementById("btn-start-system");
  const btnStartCamera = document.getElementById("btn-start-camera");
  const btnSwitchCamera = document.getElementById("btn-switch-camera");
  const btnUploadVideo = document.getElementById("btn-upload-video");
  const inputVideoFile = document.getElementById("input-video-file");
  const btnCloseZone = document.getElementById("btn-close-zone");
  const btnClearZone = document.getElementById("btn-clear-zone");
  const btnDownloadCsv = document.getElementById("btn-download-csv");
  const btnClearLog = document.getElementById("btn-clear-log");
  const inputConfidence = document.getElementById("input-confidence");
  const confidenceValueEl = document.getElementById("confidence-value");

  const statusValue = document.getElementById("status-value");
  const violationCountEl = document.getElementById("violation-count");
  const zoneStatusEl = document.getElementById("zone-status");
  const zoneHintEl = document.getElementById("zone-hint");
  const eventListEl = document.getElementById("event-list");
  const emptyLogEl = document.getElementById("empty-log");

  const overlayCtx = overlay.getContext("2d");
  const captureCanvas = document.createElement("canvas");
  const captureCtx = captureCanvas.getContext("2d");

  // Application state
  let currentStream = null;
  let currentObjectUrl = null;
  let facingMode = "environment"; // Back camera by default on mobile
  let systemRunning = false;
  let detectTimer = null;
  let requestInFlight = false;
  let lastAlertTimestamp = 0;

  let zonePoints = []; // Normalized [0..1] vertices: [{ x, y }, ...]
  let zoneClosed = false;
  let latestBoxes = [];
  let latestAlert = false;

  let audioCtx = null;
  let events = [];
  let violationTotal = 0;

  // ---- LocalStorage helpers (wrapped in try/catch for privacy modes / quota) ----

  function loadEvents() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.slice(0, MAX_EVENTS) : [];
    } catch (err) {
      console.warn("Could not read events from localStorage:", err);
      return [];
    }
  }

  function saveEvents(list) {
    let trimmed = list.slice(0, MAX_EVENTS);
    while (trimmed.length > 0) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
        return;
      } catch (err) {
        // Drop oldest item if storage quota is exceeded
        trimmed = trimmed.slice(0, trimmed.length - 1);
      }
    }
    try {
      localStorage.setItem(STORAGE_KEY, "[]");
    } catch (err) {
      console.warn("Could not write events to localStorage:", err);
    }
  }

  // ---- Web Audio alarm (unlocked by user clicking "Start system") ----

  function unlockAudio() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;

    if (!audioCtx) {
      audioCtx = new AudioContextClass();
    }
    if (audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }

    // Play a silent 1-sample buffer so mobile browsers unlock audio output
    try {
      const buffer = audioCtx.createBuffer(1, 1, 22050);
      const source = audioCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(audioCtx.destination);
      source.start(0);
    } catch (err) {
      console.warn("Audio unlock skipped:", err);
    }
  }

  function playAlarmBeep() {
    if (!audioCtx) return;
    if (audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }

    try {
      const now = audioCtx.currentTime;
      // Two short alert tones
      [0, 0.22].forEach((offset) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = "square";
        osc.frequency.setValueAtTime(880, now + offset);

        gain.gain.setValueAtTime(0.14, now + offset);
        gain.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.16);

        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + offset);
        osc.stop(now + offset + 0.17);
      });
    } catch (err) {
      console.warn("Could not play alarm tone:", err);
    }
  }

  // ---- Video source management ----

  function stopCurrentSource() {
    if (currentStream) {
      currentStream.getTracks().forEach((track) => track.stop());
      currentStream = null;
    }
    if (currentObjectUrl) {
      URL.revokeObjectURL(currentObjectUrl);
      currentObjectUrl = null;
    }
    video.srcObject = null;
    video.removeAttribute("src");
    video.load();
  }

  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      zoneHintEl.textContent = "Camera API not available. Use Upload video instead.";
      return;
    }

    stopCurrentSource();
    latestBoxes = [];
    latestAlert = false;
    updateStatusUI(false);

    try {
      const constraints = {
        audio: false,
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
      };
      currentStream = await navigator.mediaDevices.getUserMedia(constraints);
      video.srcObject = currentStream;
      video.loop = false;
      await video.play();
      placeholder.classList.add("hidden");
      syncOverlaySize();
    } catch (err) {
      console.error("Camera error:", err);
      placeholder.classList.remove("hidden");
      zoneHintEl.textContent = "Could not open camera. Check permissions or upload a video.";
    }
  }

  async function switchCamera() {
    facingMode = facingMode === "environment" ? "user" : "environment";
    if (currentStream) {
      await startCamera();
    } else {
      zoneHintEl.textContent =
        facingMode === "environment"
          ? "Next camera: back. Press Start camera."
          : "Next camera: front. Press Start camera.";
    }
  }

  function handleVideoUpload(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;

    stopCurrentSource();
    latestBoxes = [];
    latestAlert = false;
    updateStatusUI(false);

    currentObjectUrl = URL.createObjectURL(file);
    video.src = currentObjectUrl;
    video.loop = true;
    video.muted = true;
    video.playsInline = true;
    placeholder.classList.add("hidden");

    video.play().catch((err) => {
      console.warn("Video play failed:", err);
    });
    // Allow re-uploading the same file later if desired
    event.target.value = "";
  }

  // ---- Overlay canvas sizing and drawing ----

  function syncOverlaySize() {
    const width = video.clientWidth || viewport.clientWidth;
    const height = video.clientHeight || viewport.clientHeight;
    if (width > 0 && height > 0) {
      if (overlay.width !== width || overlay.height !== height) {
        overlay.width = width;
        overlay.height = height;
      }
      drawOverlay();
    }
  }

  function drawSceneOnContext(ctx, width, height) {
    // Draw danger zone polygon
    if (zonePoints.length > 0) {
      ctx.save();
      ctx.beginPath();
      zonePoints.forEach((pt, index) => {
        const px = pt.x * width;
        const py = pt.y * height;
        if (index === 0) {
          ctx.moveTo(px, py);
        } else {
          ctx.lineTo(px, py);
        }
      });

      if (zoneClosed && zonePoints.length >= 3) {
        ctx.closePath();
        ctx.fillStyle = "rgba(192, 57, 43, 0.16)";
        ctx.fill();
      }

      ctx.strokeStyle = COLOR_ALERT;
      ctx.lineWidth = 2;
      ctx.stroke();

      // Draw vertex markers
      ctx.fillStyle = COLOR_ALERT;
      zonePoints.forEach((pt) => {
        const px = pt.x * width;
        const py = pt.y * height;
        ctx.fillRect(px - 3, py - 3, 6, 6);
      });
      ctx.restore();
    }

    // Draw detected person bounding boxes and bottom-center foot points
    latestBoxes.forEach((box) => {
      const x1 = box.x1 * width;
      const y1 = box.y1 * height;
      const boxW = (box.x2 - box.x1) * width;
      const boxH = (box.y2 - box.y1) * height;
      const color = box.in_zone ? COLOR_ALERT : COLOR_BOX_SAFE;

      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = box.in_zone ? 2.5 : 1.5;
      ctx.strokeRect(x1, y1, boxW, boxH);

      // Label tag
      const label = box.in_zone
        ? `person ${Math.round(box.confidence * 100)}% IN ZONE`
        : `person ${Math.round(box.confidence * 100)}%`;
      ctx.font = "12px system-ui, Segoe UI, Arial, sans-serif";
      const textWidth = ctx.measureText(label).width;
      const tagY = Math.max(16, y1);

      ctx.fillStyle = box.in_zone ? COLOR_ALERT : COLOR_TEXT_DARK;
      ctx.fillRect(x1, tagY - 16, textWidth + 8, 16);
      ctx.fillStyle = "#f2f2f0";
      ctx.fillText(label, x1 + 4, tagY - 4);

      // Bottom-center point used for polygon test
      if (Array.isArray(box.bottom_center)) {
        const bx = box.bottom_center[0] * width;
        const by = box.bottom_center[1] * height;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(bx, by, 4, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    });
  }

  function drawOverlay() {
    overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
    drawSceneOnContext(overlayCtx, overlay.width, overlay.height);
  }

  // ---- Zone drawing controls ----

  function handleCanvasPointerDown(event) {
    event.preventDefault();

    if (video.videoWidth === 0 || video.videoHeight === 0) {
      zoneHintEl.textContent = "Start camera or upload a video first.";
      return;
    }

    if (zoneClosed) {
      zoneHintEl.textContent = "Zone is active. Press Clear zone to draw a new one.";
      return;
    }

    const rect = overlay.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));

    zonePoints.push({ x, y });
    updateZoneUI();
    drawOverlay();
  }

  function closeZone() {
    if (zonePoints.length < 3) {
      zoneHintEl.textContent = "Add at least 3 points before closing the zone.";
      return;
    }
    zoneClosed = true;
    updateZoneUI();
    drawOverlay();
  }

  function clearZone() {
    zonePoints = [];
    zoneClosed = false;
    latestAlert = false;
    updateStatusUI(false);
    updateZoneUI();
    drawOverlay();
  }

  function updateZoneUI() {
    if (zoneClosed && zonePoints.length >= 3) {
      zoneStatusEl.textContent = `Active (${zonePoints.length} pts)`;
      zoneStatusEl.classList.add("zone-active");
      zoneHintEl.textContent = "Zone active. Press Clear zone to redraw.";
    } else if (zonePoints.length > 0) {
      zoneStatusEl.textContent = `Drawing (${zonePoints.length} pts)`;
      zoneStatusEl.classList.remove("zone-active");
      zoneHintEl.textContent =
        zonePoints.length < 3
          ? `Add ${3 - zonePoints.length} more point(s), then press Close zone.`
          : "Tap more points or press Close zone.";
    } else {
      zoneStatusEl.textContent = "Not set";
      zoneStatusEl.classList.remove("zone-active");
      zoneHintEl.textContent = "Tap on video to mark zone points.";
    }
  }

  // ---- Detection loop ----

  function toggleSystem() {
    if (systemRunning) {
      stopSystem();
    } else {
      startSystem();
    }
  }

  function startSystem() {
    unlockAudio();
    if ((video.src || video.srcObject) && video.paused) {
      video.play().catch(() => {});
    }
    systemRunning = true;
    btnStartSystem.textContent = "Stop system";
    btnStartSystem.classList.add("is-active");

    if (!detectTimer) {
      detectTimer = setInterval(runDetectionTick, DETECT_INTERVAL_MS);
    }
    runDetectionTick();
  }

  function stopSystem() {
    systemRunning = false;
    btnStartSystem.textContent = "Start system";
    btnStartSystem.classList.remove("is-active");

    if (detectTimer) {
      clearInterval(detectTimer);
      detectTimer = null;
    }
    latestAlert = false;
    updateStatusUI(false);
  }

  async function runDetectionTick() {
    if (!systemRunning || requestInFlight) return;
    if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
      return;
    }
    if (video.paused || video.ended) return;

    requestInFlight = true;

    try {
      const targetWidth = Math.min(MAX_FRAME_WIDTH, video.videoWidth);
      const targetHeight = Math.max(
        1,
        Math.round((targetWidth / video.videoWidth) * video.videoHeight)
      );

      captureCanvas.width = targetWidth;
      captureCanvas.height = targetHeight;
      captureCtx.drawImage(video, 0, 0, targetWidth, targetHeight);

      const blob = await new Promise((resolve) =>
        captureCanvas.toBlob(resolve, "image/jpeg", 0.75)
      );
      if (!blob) return;

      const formData = new FormData();
      formData.append("file", blob, "frame.jpg");
      const activeZone = zoneClosed && zonePoints.length >= 3 ? zonePoints : [];
      formData.append("zone", JSON.stringify(activeZone));
      formData.append("confidence", inputConfidence.value);

      const response = await fetch("/api/detect", {
        method: "POST",
        body: formData,
      });

      if (!response.ok) {
        console.warn("Detection request failed:", response.status);
        return;
      }

      const data = await response.json();
      latestBoxes = Array.isArray(data.boxes) ? data.boxes : [];
      latestAlert = Boolean(data.alert);

      drawOverlay();
      updateStatusUI(latestAlert);

      if (latestAlert) {
        handleViolationAlert(data.violation_count || 1);
      }
    } catch (err) {
      console.warn("Detection error:", err);
    } finally {
      requestInFlight = false;
    }
  }

  function updateStatusUI(isAlert) {
    if (isAlert) {
      statusValue.textContent = "ALERT";
      statusValue.classList.remove("status-safe");
      statusValue.classList.add("status-alert");
      viewport.classList.add("is-alert");
    } else {
      statusValue.textContent = "SAFE";
      statusValue.classList.remove("status-alert");
      statusValue.classList.add("status-safe");
      viewport.classList.remove("is-alert");
    }
  }

  function captureThumbnailDataUrl() {
    const thumbWidth = 320;
    const thumbHeight = Math.max(
      1,
      Math.round((thumbWidth / video.videoWidth) * video.videoHeight)
    );
    const thumbCanvas = document.createElement("canvas");
    thumbCanvas.width = thumbWidth;
    thumbCanvas.height = thumbHeight;
    const thumbCtx = thumbCanvas.getContext("2d");

    thumbCtx.drawImage(video, 0, 0, thumbWidth, thumbHeight);
    drawSceneOnContext(thumbCtx, thumbWidth, thumbHeight);
    return thumbCanvas.toDataURL("image/jpeg", 0.6);
  }

  function handleViolationAlert(inZoneCount) {
    const now = Date.now();
    if (now - lastAlertTimestamp < ALERT_COOLDOWN_MS) {
      return;
    }
    lastAlertTimestamp = now;

    // Audio and tactile alerts
    playAlarmBeep();
    if (typeof navigator.vibrate === "function") {
      navigator.vibrate([200, 100, 200]);
    }

    // Record snapshot event
    const timestampIso = new Date(now).toISOString();
    const timeLabel = new Date(now).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });

    const entry = {
      id: `${now}`,
      timestamp: timestampIso,
      timeLabel,
      violations: inZoneCount,
      message:
        inZoneCount === 1
          ? "1 person entered danger zone"
          : `${inZoneCount} people entered danger zone`,
      thumbnail: captureThumbnailDataUrl(),
    };

    violationTotal += 1;
    events = [entry, ...events].slice(0, MAX_EVENTS);
    saveEvents(events);
    renderEvents();
  }

  // ---- Event log rendering, clear, and CSV export ----

  function renderEvents() {
    violationCountEl.textContent = String(violationTotal);

    // Clear existing rows while keeping empty-log element reference
    eventListEl.innerHTML = "";

    if (events.length === 0) {
      eventListEl.appendChild(emptyLogEl);
      emptyLogEl.style.display = "block";
      return;
    }

    events.forEach((ev) => {
      const row = document.createElement("div");
      row.className = "event-row";

      const img = document.createElement("img");
      img.className = "event-thumb";
      img.alt = "Alert snapshot";
      img.src = ev.thumbnail || "";

      const info = document.createElement("div");
      info.className = "event-info";

      const timeEl = document.createElement("span");
      timeEl.className = "event-time";
      timeEl.textContent = ev.timeLabel || ev.timestamp;

      const textEl = document.createElement("span");
      textEl.className = "event-text";
      textEl.textContent = ev.message;

      info.appendChild(timeEl);
      info.appendChild(textEl);
      row.appendChild(img);
      row.appendChild(info);
      eventListEl.appendChild(row);
    });
  }

  function clearLog() {
    events = [];
    violationTotal = 0;
    saveEvents(events);
    renderEvents();
  }

  function escapeCsvCell(value) {
    const str = String(value ?? "");
    return `"${str.replace(/"/g, '""')}"`;
  }

  function downloadCsv() {
    if (events.length === 0) return;

    const header = ["timestamp", "time", "violations_in_frame", "message"];
    const rows = events.map((ev) =>
      [
        escapeCsvCell(ev.timestamp),
        escapeCsvCell(ev.timeLabel),
        escapeCsvCell(ev.violations),
        escapeCsvCell(ev.message),
      ].join(",")
    );

    const csvContent = [header.join(","), ...rows].join("\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);

    const link = document.createElement("a");
    link.href = url;
    link.download = `safety-zone-events-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  // ---- Wire up listeners and initialize ----

  btnStartSystem.addEventListener("click", toggleSystem);
  btnStartCamera.addEventListener("click", startCamera);
  btnSwitchCamera.addEventListener("click", switchCamera);
  btnUploadVideo.addEventListener("click", () => inputVideoFile.click());
  inputVideoFile.addEventListener("change", handleVideoUpload);

  btnCloseZone.addEventListener("click", closeZone);
  btnClearZone.addEventListener("click", clearZone);

  btnClearLog.addEventListener("click", clearLog);
  btnDownloadCsv.addEventListener("click", downloadCsv);
  inputConfidence.addEventListener("input", () => {
    confidenceValueEl.textContent = Number(inputConfidence.value).toFixed(2);
  });

  overlay.addEventListener("pointerdown", handleCanvasPointerDown);
  video.addEventListener("loadedmetadata", syncOverlaySize);
  video.addEventListener("resize", syncOverlaySize);
  window.addEventListener("resize", syncOverlaySize);

  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(syncOverlaySize);
    observer.observe(video);
  }

  // Initial load from localStorage
  events = loadEvents();
  violationTotal = events.length;
  updateZoneUI();
  updateStatusUI(false);
  renderEvents();
})();
