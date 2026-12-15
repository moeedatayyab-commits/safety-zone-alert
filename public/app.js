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
  const DETECT_INTERVAL_MS = 333; // Target interval between requests (~3 FPS max)
  const ALERT_COOLDOWN_MS = 5000; // 5 seconds between logged alerts and alarms
  const API_TIMEOUT_MS = 8000;    // Abort /api/detect if no response within 8s (cold start safe)
  const MAX_MISS_FRAMES = 2;      // Keep boxes/presence for up to 2 missed responses
  const NO_PERSON_HINT_MS = 5000; // Show camera framing hint after 5s with 0 people
  const MAX_FRAME_WIDTH = 480;    // Downscale frame width sent to backend
  const ENROLLED_FRAME_WIDTH = 640; // Frame width when owner face is enrolled
  const UNVERIFIED_GRACE_MS = 4000; // Wait 4s on no_face before alerting as unverified
  const UNKNOWN_CONFIRM_COUNT = 2;  // Consecutive unknown responses before alerting
  const TRACK_IOU_THRESHOLD = 0.3;  // Minimum IoU to match a person across frames
  const OVERLAP_RESET_IOU = 0.45;   // Drop owner identity if two boxes overlap heavily
  const OWNER_ID = "OWNER-001";
  const ENROLL_STORAGE_KEY = "safetyzone_owner_face_v1";
  const JPEG_QUALITY = 0.6;       // JPEG compression quality for /api/detect frames
  const SNAPSHOT_WIDTH = 640;     // Snapshot width for downloads and Discord alerts
  const SNAPSHOT_QUALITY = 0.8;   // JPEG compression quality for alert snapshots
  const NOTIFY_TIMEOUT_MS = 9000; // Abort /api/notify if no response within 9s
  const NOTIFY_RETRY_DELAY_MS = 1500; // Retry /api/notify once after 1.5s on network/5xx error
  const DEFAULT_LIVE_CONFIDENCE = 0.5;
  const LIVE_MAX_CONFIDENCE = 0.7;
  const LIVE_CLAMPED_CONFIDENCE = 0.6;
  const MAX_EVENTS = 30;          // Maximum events stored in localStorage
  const STORAGE_KEY = "safetyzone_events_v1";
  const CONF_STORAGE_KEY = "safetyzone_confidence_v1";
  const SEND_ALERT_STORAGE_KEY = "safetyzone_send_alert_v1";
  const AUTO_DOWNLOAD_STORAGE_KEY = "safetyzone_auto_download_v1";
  const ANALYSIS_SPEED_STORAGE_KEY = "safetyzone_analysis_speed_v1";
  const RECORD_SESSION_STORAGE_KEY = "safetyzone_record_session_v1";
  const DEFAULT_ANALYSIS_STEP_SECONDS = 0.5; // Default video time step (Analyze mode)
  const ANALYZE_TIMEOUT_MS = 8000;    // Per-frame timeout in Analyze mode
  const ANALYZE_RETRIES = 2;          // Retries for a failed frame before it is skipped
  const EDGE_SNAP_PX = 24;            // Zone points tapped near the video edge snap to the edge
  const RECORD_FPS = 15;              // Session recording frame rate
  const RECORD_BITRATE = 1500000;     // Session recording bitrate (~1.5 Mbit/s)
  const RECORD_MAX_WIDTH = 640;       // Max width of recorded composite canvas
  const RECORD_TIMESLICE_MS = 1000;   // Collect recorded chunks every second
  const RECORD_URL_REVOKE_MS = 30000; // Revoke object URL 30s after download

  // Colors matching the CSS palette
  const COLOR_ALERT = "#c8372d";
  const COLOR_ZONE_FILL = "rgba(200, 55, 45, 0.20)";
  const COLOR_BOX_SAFE = "#d9a441";
  const COLOR_BOX_OWNER = "#2e8b57";
  const COLOR_TEXT_DARK = "#1f2328";
  const COLOR_TEXT_LIGHT = "#ffffff";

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
  const chkSendAlert = document.getElementById("chk-send-alert");
  const sendAlertHintEl = document.getElementById("send-alert-hint");
  const btnTestAlert = document.getElementById("btn-test-alert");
  const chkAutoDownload = document.getElementById("chk-auto-download");
  const btnDownloadCsv = document.getElementById("btn-download-csv");
  const btnClearLog = document.getElementById("btn-clear-log");
  const inputConfidence = document.getElementById("input-confidence");
  const confidenceValueEl = document.getElementById("confidence-value");

  const statusValue = document.getElementById("status-value");
  const violationCountEl = document.getElementById("violation-count");
  const zoneStatusEl = document.getElementById("zone-status");
  const zoneHintEl = document.getElementById("zone-hint");
  const cameraHintEl = document.getElementById("camera-hint");
  const serverHintEl = document.getElementById("server-hint");
  const debugLineEl = document.getElementById("debug-line");
  const eventListEl = document.getElementById("event-list");
  const emptyLogEl = document.getElementById("empty-log");
  const chkAnalysisAlerts = document.getElementById("chk-analysis-alerts");
  const chkRecordSession = document.getElementById("chk-record-session");
  const selectAnalysisSpeed = document.getElementById("select-analysis-speed");
  const analysisProgressEl = document.getElementById("analysis-progress");
  const analysisSummaryEl = document.getElementById("analysis-summary");
  const btnDownloadSummary = document.getElementById("btn-download-summary");
  const chkFaceConsent = document.getElementById("chk-face-consent");
  const inputOwnerName = document.getElementById("input-owner-name");
  const btnEnrollFace = document.getElementById("btn-enroll-face");
  const btnDeleteFace = document.getElementById("btn-delete-face");
  const enrollBadgeEl = document.getElementById("enroll-badge");
  const enrollStatusEl = document.getElementById("enroll-status");
  const recordingStatusEl = document.getElementById("recording-status");
  const btnDownloadRecording = document.getElementById("btn-download-recording");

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
  const snapshotBlobsById = new Map();
  let violationTotal = 0;
  let lastPeopleCount = 0;
  let lastInZoneCount = 0;
  let lastAlertFlag = false;
  let lastApiMs = 0;
  let lastDiscordStatus = "no alert sent yet";
  let cameraActive = false;
  let consecutiveMisses = 0;
  let lastValidBoxes = [];
  let lastValidAlert = false;
  let wasInZone = false;
  let zeroPeopleSince = null;
  let sourceType = null;            // "camera" | "video" | null
  let analysisRunning = false;
  let analysisRunId = 0;            // changes when an analysis is cancelled or replaced
  let analysisStopRequested = false;
  let lastAlertVideoTime = null;
  let analysisViolationTimes = [];
  let analysisLog = [];             // one row per analysed frame
  let analysisSummary = null;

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

  function loadConfidence() {
    try {
      const raw = localStorage.getItem(CONF_STORAGE_KEY);
      if (raw === null) return null;
      const num = Number(raw);
      if (!Number.isFinite(num) || num < 0.5 || num > 0.95) return null;
      return num;
    } catch (err) {
      console.warn("Could not read confidence from localStorage:", err);
      return null;
    }
  }

  function saveConfidence(value) {
    try {
      localStorage.setItem(CONF_STORAGE_KEY, String(value));
    } catch (err) {
      console.warn("Could not write confidence to localStorage:", err);
    }
  }

  function loadBooleanPref(key, defaultValue) {
    try {
      const raw = localStorage.getItem(key);
      if (raw === null) return defaultValue;
      if (raw === "true") return true;
      if (raw === "false") return false;
      return defaultValue;
    } catch (err) {
      console.warn("Could not read preference from localStorage:", err);
      return defaultValue;
    }
  }

  function saveBooleanPref(key, value) {
    try {
      localStorage.setItem(key, String(Boolean(value)));
    } catch (err) {
      console.warn("Could not write preference to localStorage:", err);
    }
  }

  // ---- Web Audio alarm (unlocked by user clicking "Start system") ----

  function loadAnalysisSpeed() {
    try {
      const raw = localStorage.getItem(ANALYSIS_SPEED_STORAGE_KEY);
      if (raw === null) return DEFAULT_ANALYSIS_STEP_SECONDS;
      const num = Number(raw);
      if (num === 0.25 || num === 0.5 || num === 1) return num;
      return DEFAULT_ANALYSIS_STEP_SECONDS;
    } catch {
      return DEFAULT_ANALYSIS_STEP_SECONDS;
    }
  }

  function saveAnalysisSpeed(value) {
    try {
      localStorage.setItem(ANALYSIS_SPEED_STORAGE_KEY, String(value));
    } catch (err) {
      console.warn("Could not save analysis speed:", err);
    }
  }

  function getAnalysisStepSeconds() {
    if (!selectAnalysisSpeed) return DEFAULT_ANALYSIS_STEP_SECONDS;
    const val = Number(selectAnalysisSpeed.value);
    return val === 0.25 || val === 0.5 || val === 1 ? val : DEFAULT_ANALYSIS_STEP_SECONDS;
  }

  function unlockAudio() {
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return;

      if (!audioCtx) {
        audioCtx = new AudioContextClass();
      }
      if (audioCtx.state === "suspended") {
        audioCtx.resume().catch(() => {});
      }

      // Play a silent 1-sample buffer so mobile browsers unlock audio output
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
    stopSessionRecording();
    cancelAnalysis();
    sourceType = null;
    video.onerror = null;
    cameraActive = false;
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
    viewport.classList.remove("has-video");
    resetDetectionState();
    updateDebugLine();
    updateSendAlertHint();
  }

  function resetDetectionState() {
    latestBoxes = [];
    latestAlert = false;
    consecutiveMisses = 0;
    lastValidBoxes = [];
    lastValidAlert = false;
    wasInZone = false;
    zeroPeopleSince = null;
    lastPeopleCount = 0;
    lastInZoneCount = 0;
    lastAlertFlag = false;
    updateNoPersonHint();
    setServerHint("");
  }

  function setServerHint(message) {
    if (!serverHintEl) return;
    if (message) {
      serverHintEl.textContent = message;
      serverHintEl.hidden = false;
    } else {
      serverHintEl.textContent = "";
      serverHintEl.hidden = true;
    }
  }

  function updateNoPersonHint() {
    if (!cameraHintEl) return;
    if (!cameraActive || latestBoxes.length > 0) {
      zeroPeopleSince = null;
      cameraHintEl.hidden = true;
      cameraHintEl.textContent = "";
      return;
    }
    const now = Date.now();
    if (zeroPeopleSince === null) {
      zeroPeopleSince = now;
    }
    if (now - zeroPeopleSince >= NO_PERSON_HINT_MS) {
      cameraHintEl.textContent =
        "No person detected. Stand 2 to 4 meters away, full body in view, with good light.";
      cameraHintEl.hidden = false;
    }
  }

  function waitForVideoReady(videoEl) {
    if (videoEl.videoWidth > 0 && !videoEl.paused && videoEl.readyState >= 2) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const checkReady = () => {
        if (videoEl.videoWidth > 0 && !videoEl.paused && videoEl.readyState >= 2) {
          cleanup();
          resolve();
        }
      };
      const cleanup = () => {
        videoEl.removeEventListener("loadedmetadata", checkReady);
        videoEl.removeEventListener("playing", checkReady);
        videoEl.removeEventListener("canplay", checkReady);
      };
      videoEl.addEventListener("loadedmetadata", checkReady);
      videoEl.addEventListener("playing", checkReady);
      videoEl.addEventListener("canplay", checkReady);
    });
  }

  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      zoneHintEl.textContent = "Camera API not available. Use Upload video instead.";
      return;
    }

    stopCurrentSource();
    if (systemRunning && analysisStopRequested) stopSystem();
    updateStatusUI(false);
    clearAnalysisOutput();
    sourceType = "camera";

    // Default live camera confidence to 0.5 unless user saved another value;
    // clamp if saved confidence is above LIVE_MAX_CONFIDENCE.
    const savedConf = loadConfidence();
    if (savedConf === null) {
      inputConfidence.value = String(DEFAULT_LIVE_CONFIDENCE);
      confidenceValueEl.textContent = DEFAULT_LIVE_CONFIDENCE.toFixed(2);
    } else if (savedConf > LIVE_MAX_CONFIDENCE) {
      inputConfidence.value = String(LIVE_CLAMPED_CONFIDENCE);
      confidenceValueEl.textContent = LIVE_CLAMPED_CONFIDENCE.toFixed(2);
      saveConfidence(LIVE_CLAMPED_CONFIDENCE);
      if (cameraHintEl) {
        cameraHintEl.textContent = "Detection confidence lowered to 0.60 for the live camera.";
        cameraHintEl.hidden = false;
      }
    }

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
      cameraActive = true;
      video.srcObject = currentStream;
      video.loop = false;
      await video.play();
      await waitForVideoReady(video);
      viewport.classList.add("has-video");
      placeholder.classList.add("hidden");
      syncOverlaySize();
      ensureDetectionLoop();
    } catch (err) {
      cameraActive = false;
      sourceType = null;
      console.error("Camera error:", err);
      placeholder.classList.remove("hidden");
      zoneHintEl.textContent = "Could not open camera. Check permissions or upload a video.";
    }
  }

  async function switchCamera() {
    const wasRunning = systemRunning;
    facingMode = facingMode === "environment" ? "user" : "environment";
    if (currentStream) {
      await startCamera();
      if (wasRunning && sourceType === "camera") {
        startSessionRecording();
      }
    } else {
      zoneHintEl.textContent =
        facingMode === "environment"
          ? "Next camera: back. Press Start camera."
          : "Next camera: front. Press Start camera.";
    }
  }

  function onUploadedVideoReady() {
    // Show the first frame so the zone can be drawn; do not play (Analyze mode steps through the video)
    try {
      video.pause();
      if (video.currentTime < 0.05) video.currentTime = 0.05;
    } catch (err) {
      console.warn("Could not show first frame:", err);
    }
    video.addEventListener("seeked", syncOverlaySize, { once: true });
    syncOverlaySize();
    zoneHintEl.textContent =
      "Video loaded. Tap the video to draw the zone, press Close zone, then Start system.";
  }

  function handleVideoUpload(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;

    stopCurrentSource();
    if (systemRunning) stopSystem();
    updateStatusUI(false);
    clearAnalysisOutput();
    sourceType = "video";

    currentObjectUrl = URL.createObjectURL(file);
    video.autoplay = false;
    video.loop = false;
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.onerror = () => {
      if (!video.getAttribute("src")) return;
      zoneHintEl.textContent =
        "This video format cannot be played in this browser. Record in landscape with the most compatible (H.264) setting.";
    };
    video.addEventListener("loadeddata", onUploadedVideoReady, { once: true });
    video.addEventListener("loadedmetadata", onUploadedVideoReady, { once: true });
    video.src = currentObjectUrl;
    video.load();
    viewport.classList.add("has-video");
    placeholder.classList.add("hidden");
    zoneHintEl.textContent = "Loading video...";
    updateDebugLine();
    updateSendAlertHint();
    // Allow re-uploading the same file later if desired
    event.target.value = "";
  }

  // ---- Overlay canvas sizing and drawing ----

  function syncOverlaySize() {
    const videoRect = video.getBoundingClientRect();
    const viewportRect = viewport.getBoundingClientRect();
    const width = Math.round(videoRect.width) || video.clientWidth || viewport.clientWidth;
    const height = Math.round(videoRect.height) || video.clientHeight || viewport.clientHeight;
    if (width > 0 && height > 0) {
      if (videoRect.width > 0 && videoRect.height > 0 && viewportRect.width > 0) {
        overlay.style.left = `${videoRect.left - viewportRect.left}px`;
        overlay.style.top = `${videoRect.top - viewportRect.top}px`;
        overlay.style.width = `${videoRect.width}px`;
        overlay.style.height = `${videoRect.height}px`;
      }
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
        ctx.fillStyle = COLOR_ZONE_FILL;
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
      const isOwner = isOwnerEnrolled() && box._identity === "owner";
      const color = isOwner
        ? COLOR_BOX_OWNER
        : box.in_zone
        ? COLOR_ALERT
        : COLOR_BOX_SAFE;

      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = box.in_zone && !isOwner ? 2.5 : 1.5;
      ctx.strokeRect(x1, y1, boxW, boxH);

      // Label tag
      let label = box.in_zone
        ? `person ${Math.round(box.confidence * 100)}% IN ZONE`
        : `person ${Math.round(box.confidence * 100)}%`;
      if (isOwnerEnrolled()) {
        if (isOwner) {
          label = `Safe: ${ownerProfile.name}`;
        } else if (box.in_zone && box._identity === "checking") {
          label = "Checking...";
        } else if (box.in_zone && box._identity === "unknown") {
          label = "Unknown person IN ZONE";
        } else if (box.in_zone && box._identity === "unverified") {
          label = "Unverified person IN ZONE";
        }
      }
      ctx.font = "12px system-ui, Segoe UI, Arial, sans-serif";
      const textWidth = ctx.measureText(label).width;
      const tagY = Math.max(16, y1);

      ctx.fillStyle = isOwner
        ? COLOR_BOX_OWNER
        : box.in_zone
        ? COLOR_ALERT
        : COLOR_TEXT_DARK;
      ctx.fillRect(x1, tagY - 16, textWidth + 8, 16);
      ctx.fillStyle = isOwner ? COLOR_TEXT_DARK : COLOR_TEXT_LIGHT;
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
    if (event.isPrimary === false) return;
    event.preventDefault();

    if (video.videoWidth === 0 || video.videoHeight === 0) {
      zoneHintEl.textContent = "Start camera or upload a video first.";
      return;
    }

    if (zoneClosed) {
      zoneHintEl.textContent = "Zone is active. Press Clear zone to draw a new one.";
      return;
    }

    syncOverlaySize();
    const canvasRect = overlay.getBoundingClientRect();
    const videoRect = video.getBoundingClientRect();
    const refRect =
      videoRect.width > 0 && videoRect.height > 0 ? videoRect : canvasRect;
    if (refRect.width === 0 || refRect.height === 0) return;

    let x = Number(
      Math.max(0, Math.min(1, (event.clientX - refRect.left) / refRect.width)).toFixed(4)
    );
    let y = Number(
      Math.max(0, Math.min(1, (event.clientY - refRect.top) / refRect.height)).toFixed(4)
    );
    // Snap points tapped near an edge exactly onto that edge, so the zone can reach the frame border
    const snapX = EDGE_SNAP_PX / refRect.width;
    const snapY = EDGE_SNAP_PX / refRect.height;
    if (x < snapX) x = 0;
    else if (x > 1 - snapX) x = 1;
    if (y < snapY) y = 0;
    else if (y > 1 - snapY) y = 1;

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
    ensureDetectionLoop();
    runDetectionTick();
  }

  function clearZone() {
    zonePoints = [];
    zoneClosed = false;
    latestAlert = false;
    lastValidAlert = false;
    wasInZone = false;
    lastInZoneCount = 0;
    lastAlertFlag = false;
    updateStatusUI(false);
    updateZoneUI();
    drawOverlay();
  }

  function setDiscordStatus(status) {
    lastDiscordStatus = status;
    updateDebugLine();
    updateSendAlertHint();
    const firstStatusEl = eventListEl ? eventListEl.querySelector(".event-discord-status") : null;
    if (firstStatusEl) {
      firstStatusEl.textContent = `Discord: ${lastDiscordStatus}`;
    }
  }

  function updateDebugLine() {
    if (!debugLineEl) return;
    const zoneState = zoneClosed ? "closed" : "open";
    const systemState = systemRunning ? "on" : "off";
    const sourceLabel = sourceType === "video" ? "video" : sourceType === "camera" ? "camera" : "none";
    const videoTimeLabel =
      sourceType === "video" ? ` | Video time: ${(video.currentTime || 0).toFixed(1)} s` : "";
    const faceDebugLabel = isOwnerEnrolled()
      ? ` | Face: ${lastFaceDebugStatus} (${lastFaceDebugSim.toFixed(3)})`
      : "";
    debugLineEl.textContent =
      `Zone: ${zoneState} (${zonePoints.length} points) | ` +
      `System: ${systemState} | ` +
      `People: ${lastPeopleCount} | ` +
      `In zone: ${lastInZoneCount} | ` +
      `Last alert flag: ${lastAlertFlag} | ` +
      `Last API ms: ${lastApiMs} | ` +
      `Source: ${sourceLabel}${videoTimeLabel} | ` +
      `Discord: ${lastDiscordStatus}${faceDebugLabel}`;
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
    updateDebugLine();
    updateSendAlertHint();
  }

  // ---- Analyze mode (uploaded videos): frame by frame, no frame is skipped ----

  function cancelAnalysis() {
    analysisRunId += 1; // invalidates any running analysis loop
    analysisRunning = false;
    analysisStopRequested = false;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function clearAnalysisOutput() {
    analysisSummary = null;
    analysisLog = [];
    analysisViolationTimes = [];
    if (analysisProgressEl) {
      analysisProgressEl.textContent = "";
      analysisProgressEl.hidden = true;
    }
    if (analysisSummaryEl) {
      analysisSummaryEl.textContent = "";
      analysisSummaryEl.hidden = true;
    }
    if (btnDownloadSummary) btnDownloadSummary.hidden = true;
  }

  function waitForPaintedFrame() {
    return new Promise((resolve) => {
      if (typeof video.requestVideoFrameCallback === "function") {
        const timer = setTimeout(resolve, 300);
        video.requestVideoFrameCallback(() => {
          clearTimeout(timer);
          resolve();
        });
      } else {
        setTimeout(resolve, 60);
      }
    });
  }

  function seekTo(timeSec) {
    return new Promise((resolve) => {
      const target = Math.max(0, timeSec);
      if (Math.abs(video.currentTime - target) < 0.001 && video.readyState >= 2) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        video.removeEventListener("seeked", finish);
        resolve();
      };
      const timer = setTimeout(finish, 4000); // never hang on a browser that skips "seeked"
      video.addEventListener("seeked", finish);
      try {
        video.currentTime = target;
      } catch (err) {
        finish();
      }
    }).then(waitForPaintedFrame);
  }

  async function detectCurrentFrame(timeoutMs) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const maxW = isOwnerEnrolled() ? ENROLLED_FRAME_WIDTH : MAX_FRAME_WIDTH;
      const targetWidth = Math.min(maxW, video.videoWidth);
      const targetHeight = Math.max(
        1,
        Math.round((targetWidth / video.videoWidth) * video.videoHeight)
      );
      captureCanvas.width = targetWidth;
      captureCanvas.height = targetHeight;
      captureCtx.drawImage(video, 0, 0, targetWidth, targetHeight);
      const blob = await new Promise((resolve) =>
        captureCanvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY)
      );
      if (!blob) return null;
      const formData = new FormData();
      formData.append("file", blob, "frame.jpg");
      formData.append("zone", JSON.stringify(zonePoints));
      formData.append("confidence", inputConfidence.value);
      if (isOwnerEnrolled()) {
        formData.append("embeddings", JSON.stringify(ownerProfile.embeddings));
      }
      const response = await fetch("/api/detect", {
        method: "POST",
        body: formData,
        signal: controller.signal,
      });
      if (!response.ok) return null;
      return await response.json();
    } catch (err) {
      console.warn("Analyze frame failed:", err);
      return null;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async function startAnalysis() {
    if (analysisRunning || sourceType !== "video") return;

    // Called from the Start system tap: wake the video up so iPhone/Android decode a frame
    let primePromise = Promise.resolve();
    if (video.readyState < 2) {
      try {
        primePromise = video.play().then(() => video.pause()).catch(() => {});
      } catch (err) {
        primePromise = Promise.resolve();
      }
    }

    analysisRunning = true;
    analysisStopRequested = false;
    const runId = ++analysisRunId;
    const isStale = () => runId !== analysisRunId || analysisStopRequested;

    clearAnalysisOutput();
    resetDetectionState();
    lastAlertVideoTime = null;
    updateStatusUI(false);

    await primePromise;
    for (let i = 0; i < 50 && video.readyState < 2 && !isStale(); i += 1) {
      await sleep(100);
    }

    const duration = video.duration;
    if (isStale() && runId !== analysisRunId) return;
    if (!isFinite(duration) || duration <= 0 || !video.videoWidth) {
      zoneHintEl.textContent =
        "Cannot read this video. Record in landscape with the most compatible (H.264) setting and upload again.";
      analysisRunning = false;
      stopSystem();
      return;
    }

    const stepSeconds = getAnalysisStepSeconds();
    const analysisStartMs = performance.now();
    let framesDone = 0;
    let failedFrames = 0;
    let apiMsTotal = 0;
    if (analysisProgressEl) analysisProgressEl.hidden = false;
    wasInZone = false;

    for (let t = 0; t <= duration && !isStale(); t += stepSeconds) {
      const frameTime = Math.min(t, Math.max(0, duration - 0.05));
      await seekTo(frameTime);
      if (isStale()) break;

      let data = null;
      let apiMs = 0;
      for (let attempt = 0; attempt <= ANALYZE_RETRIES && !isStale(); attempt += 1) {
        const started = performance.now();
        data = await detectCurrentFrame(ANALYZE_TIMEOUT_MS);
        apiMs = Math.round(performance.now() - started);
        if (data) break;
      }
      if (isStale()) break;

      if (data) {
        lastApiMs = apiMs;
        apiMsTotal += apiMs;
        framesDone += 1;
        setServerHint("");
        applyDetectionResult(data);
      } else {
        failedFrames += 1;
        setServerHint("Server not responding, frame skipped");
      }

      analysisLog.push({
        t: frameTime,
        people: lastPeopleCount,
        inZone: lastInZoneCount,
        alert: latestAlert,
        apiMs: data ? apiMs : "",
        ok: Boolean(data),
      });
      if (analysisProgressEl) {
        const fraction = duration > 0 ? Math.min(1, frameTime / duration) : 0;
        const elapsedSec = (performance.now() - analysisStartMs) / 1000;
        let etaPart = "";
        if (fraction > 0.02 && fraction < 1) {
          const remainingSec = Math.max(
            0,
            Math.round((elapsedSec / fraction) * (1 - fraction))
          );
          etaPart = `, about ${remainingSec} s left`;
        }
        analysisProgressEl.textContent =
          `Analyzed ${frameTime.toFixed(1)} s of ${duration.toFixed(1)} s ` +
          `(${framesDone} frames, ${failedFrames} failed${etaPart})`;
      }
      updateDebugLine();
    updateSendAlertHint();
    }

    if (runId !== analysisRunId) return; // cancelled by a new source: no summary

    const stopped = analysisStopRequested;
    const lastRow = analysisLog.length ? analysisLog[analysisLog.length - 1] : null;
    analysisSummary = {
      status: stopped ? "stopped by user" : "completed",
      video_length_s: duration.toFixed(1),
      analysed_until_s: lastRow ? lastRow.t.toFixed(1) : "0.0",
      step_s: stepSeconds,
      confidence: inputConfidence.value,
      frames_analysed: framesDone,
      frames_failed: failedFrames,
      violations: analysisViolationTimes.length,
      violation_times_s: analysisViolationTimes.map((v) => v.toFixed(1)).join(" "),
      avg_api_ms: framesDone ? Math.round(apiMsTotal / framesDone) : 0,
    };
    if (analysisSummaryEl) {
      analysisSummaryEl.textContent =
        `Analysis ${analysisSummary.status}\n` +
        `Video length: ${analysisSummary.video_length_s} s (analysed until ${analysisSummary.analysed_until_s} s)\n` +
        `Frames analysed: ${framesDone}, failed: ${failedFrames} (every ${stepSeconds} s)\n` +
        `Confidence: ${analysisSummary.confidence}\n` +
        `Violations: ${analysisSummary.violations}` +
        (analysisViolationTimes.length ? ` at video time ${analysisSummary.violation_times_s} s` : "") +
        `\nAverage API time: ${analysisSummary.avg_api_ms} ms per frame`;
      analysisSummaryEl.hidden = false;
    }
    if (btnDownloadSummary) btnDownloadSummary.hidden = false;
    if (analysisProgressEl) {
      analysisProgressEl.textContent = stopped ? "Analysis stopped." : "Analysis completed.";
    }

    analysisRunning = false;
    analysisStopRequested = false;
    stopSystem();
    updateStatusUI(false);
    updateDebugLine();
    updateSendAlertHint();
  }

  function downloadSummaryCsv() {
    if (!analysisSummary) return;
    const lines = ["key,value"];
    Object.entries(analysisSummary).forEach(([key, value]) => {
      lines.push(`${escapeCsvCell(key)},${escapeCsvCell(value)}`);
    });
    lines.push("");
    lines.push("video_time_s,people,in_zone,alert,api_ms,frame_ok,person_type");
    analysisLog.forEach((row) => {
      lines.push(
        [row.t.toFixed(2), row.people, row.inZone, row.alert, row.apiMs, row.ok, row.personType || "person"].join(",")
      );
    });
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    downloadBlob(blob, `safety-zone-analysis-${new Date().toISOString().slice(0, 10)}.csv`);
  }

  function applyDetectionResult(data) {
    const rawBoxes = Array.isArray(data.boxes) ? data.boxes : [];
    const rawAlert = Boolean(data.alert);

    if (rawBoxes.length > 0) {
      consecutiveMisses = 0;
      latestBoxes = rawBoxes;
      latestAlert = rawAlert;
      lastValidBoxes = rawBoxes;
      lastValidAlert = rawAlert;
    } else {
      applyMissTolerance();
    }

    if (isOwnerEnrolled()) {
      const { anyAlert, alertsToTrigger, debugStatus, debugSim } = updateTrackedPeople(latestBoxes);
      lastFaceDebugStatus = debugStatus;
      lastFaceDebugSim = debugSim;
      latestAlert = anyAlert;
      const effectiveInZoneCount = latestBoxes.filter(
        (b) => Boolean(b.in_zone) && b._identity !== "owner"
      ).length;
      lastPeopleCount = latestBoxes.length;
      lastInZoneCount = effectiveInZoneCount;
      lastAlertFlag = latestAlert;

      drawOverlay();
      updateStatusUI(latestAlert);
      updateNoPersonHint();
      updateDebugLine();
      updateSendAlertHint();

      alertsToTrigger.forEach((item) => {
        handleViolationAlert(1, item.caption, item.personType);
      });
      return;
    }

    const effectiveInZoneCount = latestBoxes.filter((b) => Boolean(b.in_zone)).length;
    lastPeopleCount = latestBoxes.length;
    lastInZoneCount = effectiveInZoneCount;
    lastAlertFlag = latestAlert;

    drawOverlay();
    updateStatusUI(latestAlert);
    updateNoPersonHint();
    updateDebugLine();
    updateSendAlertHint();

    if (latestAlert) {
      if (!wasInZone) {
        handleViolationAlert(effectiveInZoneCount || 1);
      }
      wasInZone = true;
    } else {
      wasInZone = false;
    }
  }

  // ---- Detection loop ----

  function scheduleNextTick(delayMs = DETECT_INTERVAL_MS) {
    if (detectTimer) {
      clearTimeout(detectTimer);
      detectTimer = null;
    }
    detectTimer = setTimeout(runDetectionTick, delayMs);
  }

  function ensureDetectionLoop() {
    if (!detectTimer && !requestInFlight) {
      scheduleNextTick(0);
    }
  }

  function toggleSystem() {
    if (systemRunning) {
      stopSystem();
    } else {
      startSystem();
    }
  }

  function startSystem() {
    unlockAudio();
    if (sourceType === "video") {
      if (!(zoneClosed && zonePoints.length >= 3)) {
        zoneHintEl.textContent = "Draw the zone and press Close zone first, then press Start system.";
        return;
      }
      systemRunning = true;
      btnStartSystem.textContent = "Stop system";
      btnStartSystem.classList.add("is-active");
      updateDebugLine();
    updateSendAlertHint();
      startAnalysis();
      return;
    }
    if ((video.src || video.srcObject) && video.paused) {
      video.play().catch(() => {});
    }
    systemRunning = true;
    btnStartSystem.textContent = "Stop system";
    btnStartSystem.classList.add("is-active");
    updateDebugLine();
    updateSendAlertHint();

    if (sourceType === "camera") {
      startSessionRecording();
    }

    ensureDetectionLoop();
  }

  function stopSystem() {
    if (analysisRunning) analysisStopRequested = true;
    systemRunning = false;
    btnStartSystem.textContent = "Start system";
    btnStartSystem.classList.remove("is-active");
    stopSessionRecording();
    updateDebugLine();
    updateSendAlertHint();
  }

  async function runDetectionTick() {
    if (detectTimer) {
      clearTimeout(detectTimer);
      detectTimer = null;
    }
    if (sourceType === "video") return; // Uploaded videos are processed by Analyze mode instead
    if (requestInFlight) return;

    const hasClosedZone = zoneClosed && zonePoints.length >= 3;
    if (!hasClosedZone && !systemRunning) {
      scheduleNextTick(DETECT_INTERVAL_MS);
      return;
    }
    if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
      scheduleNextTick(DETECT_INTERVAL_MS);
      return;
    }
    if (video.paused || video.ended) {
      scheduleNextTick(DETECT_INTERVAL_MS);
      return;
    }

    requestInFlight = true;
    const apiStart = performance.now();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), API_TIMEOUT_MS);

    try {
      const maxW = isOwnerEnrolled() ? ENROLLED_FRAME_WIDTH : MAX_FRAME_WIDTH;
      const targetWidth = Math.min(maxW, video.videoWidth);
      const targetHeight = Math.max(
        1,
        Math.round((targetWidth / video.videoWidth) * video.videoHeight)
      );

      captureCanvas.width = targetWidth;
      captureCanvas.height = targetHeight;
      captureCtx.drawImage(video, 0, 0, targetWidth, targetHeight);

      const blob = await new Promise((resolve) =>
        captureCanvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY)
      );
      if (!blob) return;

      const formData = new FormData();
      formData.append("file", blob, "frame.jpg");
      const activeZone = hasClosedZone ? zonePoints : [];
      formData.append("zone", JSON.stringify(activeZone));
      formData.append("confidence", inputConfidence.value);
      if (isOwnerEnrolled()) {
        formData.append("embeddings", JSON.stringify(ownerProfile.embeddings));
      }

      const response = await fetch("/api/detect", {
        method: "POST",
        body: formData,
        signal: controller.signal,
      });

      lastApiMs = Math.round(performance.now() - apiStart);

      if (!response.ok) {
        console.warn("Detection request failed:", response.status);
        setServerHint("Server not responding");
        applyMissTolerance();
        return;
      }

      setServerHint("");
      const data = await response.json();
      applyDetectionResult(data);
    } catch (err) {
      lastApiMs = Math.round(performance.now() - apiStart);
      setServerHint("Server not responding");
      applyMissTolerance();
      console.warn("Detection error:", err);
    } finally {
      clearTimeout(timeoutId);
      requestInFlight = false;
      const elapsed = performance.now() - apiStart;
      scheduleNextTick(Math.max(0, DETECT_INTERVAL_MS - elapsed));
    }
  }

  function applyMissTolerance() {
    consecutiveMisses += 1;
    if (consecutiveMisses <= MAX_MISS_FRAMES && lastValidBoxes.length > 0) {
      latestBoxes = lastValidBoxes;
      latestAlert = lastValidAlert;
    } else {
      latestBoxes = [];
      latestAlert = false;
      lastValidBoxes = [];
      lastValidAlert = false;
      wasInZone = false;
    }

    lastPeopleCount = latestBoxes.length;
    lastInZoneCount = latestBoxes.filter((b) => Boolean(b.in_zone)).length;
    lastAlertFlag = latestAlert;

    drawOverlay();
    updateStatusUI(latestAlert);
    updateNoPersonHint();
    updateDebugLine();
    updateSendAlertHint();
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

  function pad2(num) {
    return String(num).padStart(2, "0");
  }

  function formatTime24(date) {
    return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  }

  function buildSnapshotFilename(date) {
    const yyyy = date.getFullYear();
    const mm = pad2(date.getMonth() + 1);
    const dd = pad2(date.getDate());
    const hh = pad2(date.getHours());
    const min = pad2(date.getMinutes());
    const ss = pad2(date.getSeconds());
    return `safetyzone_${yyyy}${mm}${dd}_${hh}${min}${ss}.jpg`;
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  function dataUrlToBlob(dataUrl) {
    const parts = String(dataUrl || "").split(",");
    if (parts.length < 2) return null;
    const mimeMatch = parts[0].match(/:(.*?);/);
    const mime = mimeMatch ? mimeMatch[1] : "image/jpeg";
    const binary = atob(parts[1]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  }

  async function postNotifyOnce(blob, filename, caption) {
    const token = window.__szGetAccessToken ? window.__szGetAccessToken() : null;
    if (!token) {
      return {
        ok: false,
        retryable: false,
        statusText: "disabled in guest mode (log in to send Discord alerts)",
      };
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), NOTIFY_TIMEOUT_MS);
    try {
      const formData = new FormData();
      formData.append("snapshot", blob, filename);
      formData.append("caption", caption);

      const response = await fetch("/api/notify", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: formData,
        signal: controller.signal,
      });

      if (response.ok) {
        return { ok: true, retryable: false, statusText: `sent at ${formatTime24(new Date())}` };
      }

      let detail = response.statusText || "error";
      try {
        const payload = await response.json();
        if (payload && payload.error) {
          detail = payload.error;
        }
      } catch {
        // Ignore JSON parse error
      }
      return {
        ok: false,
        retryable: response.status >= 500,
        statusText: `FAILED (${response.status}: ${detail})`,
      };
    } catch (err) {
      if (err && err.name === "AbortError") {
        return { ok: false, retryable: true, statusText: "FAILED (timeout)" };
      }
      return { ok: false, retryable: true, statusText: "FAILED (network error)" };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async function sendDiscordAlert(blob, filename, caption) {
    setDiscordStatus("sending...");
    let result = await postNotifyOnce(blob, filename, caption);
    if (!result.ok && result.retryable) {
      await sleep(NOTIFY_RETRY_DELAY_MS);
      result = await postNotifyOnce(blob, filename, caption);
    }
    setDiscordStatus(result.statusText);
    if (!result.ok) {
      console.warn("Alert notification failed:", result.statusText);
    }
  }

  function drawSnapshotCanvas(width) {
    if (!video.videoWidth || !video.videoHeight) return null;
    const height = Math.max(
      1,
      Math.round((width / video.videoWidth) * video.videoHeight)
    );
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");

    ctx.drawImage(video, 0, 0, width, height);
    drawSceneOnContext(ctx, width, height);
    return canvas;
  }

  function captureThumbnailDataUrl() {
    const thumbCanvas = drawSnapshotCanvas(320);
    return thumbCanvas ? thumbCanvas.toDataURL("image/jpeg", 0.6) : "";
  }

  function handleViolationAlert(inZoneCount, captionOverride = "", personType = "person") {
    const now = Date.now();
    const inAnalysis = analysisRunning;
    const videoTime = inAnalysis ? Number(video.currentTime.toFixed(2)) : null;
    if (inAnalysis) {
      // Analyze mode: same cooldown rule, measured in video time
      if (lastAlertVideoTime !== null && videoTime - lastAlertVideoTime < ALERT_COOLDOWN_MS / 1000) {
        return;
      }
      lastAlertVideoTime = videoTime;
      analysisViolationTimes.push(videoTime);
    } else {
      if (now - lastAlertTimestamp < ALERT_COOLDOWN_MS) {
        return;
      }
      lastAlertTimestamp = now;
    }
    // During analysis, Discord and auto-download only run if "Send alerts during analysis" is on
    const allowExtras = !inAnalysis || Boolean(chkAnalysisAlerts && chkAnalysisAlerts.checked);

    // Record snapshot event and increment counter first, independent of audio/vibrate/notify
    const eventDate = new Date(now);
    const timestampIso = eventDate.toISOString();
    const timeLabel = formatTime24(eventDate);
    const filename = buildSnapshotFilename(eventDate);

    let thumbnail = "";
    try {
      thumbnail = captureThumbnailDataUrl();
    } catch (err) {
      console.warn("Thumbnail capture failed:", err);
    }

    let snapshotCanvas = null;
    try {
      snapshotCanvas = drawSnapshotCanvas(SNAPSHOT_WIDTH);
    } catch (err) {
      console.warn("Snapshot capture failed:", err);
    }

    const defaultMsg =
      inZoneCount === 1
        ? "1 person entered danger zone"
        : `${inZoneCount} people entered danger zone`;
    const entry = {
      id: `${now}_${violationTotal + 1}`,
      timestamp: timestampIso,
      timeLabel,
      filename,
      violations: inZoneCount,
      message: captionOverride || defaultMsg,
      personType: personType || "person",
      thumbnail,
      videoTime,
    };

    violationTotal += 1;
    events = [entry, ...events].slice(0, MAX_EVENTS);
    const activeIds = new Set(events.map((ev) => ev.id));
    for (const storedId of snapshotBlobsById.keys()) {
      if (!activeIds.has(storedId)) {
        snapshotBlobsById.delete(storedId);
      }
    }
    saveEvents(events);
    renderEvents();

    // Audio and tactile alerts in separate try/catch blocks
    if (systemRunning) {
      try {
        playAlarmBeep();
      } catch (err) {
        console.warn("Alarm audio failed:", err);
      }
    }

    try {
      if (typeof navigator.vibrate === "function") {
        navigator.vibrate([200, 100, 200]);
      }
    } catch (err) {
      console.warn("Vibration failed:", err);
    }

    // Encode high-res snapshot and run Discord notify BEFORE auto-download
    const caption = `Zone violation at ${timeLabel}, violation no. ${violationTotal}`;
    const processSnapshotBlob = (blob) => {
      let finalBlob = blob;
      if (!finalBlob && thumbnail) {
        try {
          finalBlob = dataUrlToBlob(thumbnail);
        } catch (err) {
          console.warn("Thumbnail fallback failed:", err);
        }
      }
      if (!finalBlob) return;

      snapshotBlobsById.set(entry.id, finalBlob);

      if (allowExtras) {
        if (chkSendAlert && chkSendAlert.checked) {
          try {
            sendDiscordAlert(finalBlob, filename, caption);
          } catch (err) {
            console.warn("Discord send failed:", err);
          }
        } else {
          setDiscordStatus("NOT sent: Send alert is unticked");
        }
      }

      if (allowExtras && chkAutoDownload && chkAutoDownload.checked) {
        try {
          downloadBlob(finalBlob, filename);
        } catch (err) {
          console.warn("Auto-download failed:", err);
        }
      }
    };

    if (snapshotCanvas) {
      try {
        snapshotCanvas.toBlob(
          (blob) => processSnapshotBlob(blob),
          "image/jpeg",
          SNAPSHOT_QUALITY
        );
      } catch (err) {
        console.warn("Snapshot encoding failed:", err);
        processSnapshotBlob(null);
      }
    } else {
      processSnapshotBlob(null);
    }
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

    events.forEach((ev, index) => {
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
      timeEl.textContent =
        (ev.timeLabel || ev.timestamp) +
        (ev.videoTime !== null && ev.videoTime !== undefined
          ? ` | video ${Number(ev.videoTime).toFixed(1)} s`
          : "");

      const textEl = document.createElement("span");
      textEl.className = "event-text";
      textEl.textContent = ev.message;

      const fallbackDate = ev.timestamp ? new Date(ev.timestamp) : new Date();
      const downloadFilename = ev.filename || buildSnapshotFilename(fallbackDate);
      const downloadLink = document.createElement("a");
      downloadLink.className = "event-download";
      downloadLink.href = "#";
      downloadLink.download = downloadFilename;
      downloadLink.textContent = "Download";
      downloadLink.addEventListener("click", (event) => {
        event.preventDefault();
        try {
          const blob = snapshotBlobsById.get(ev.id) || dataUrlToBlob(ev.thumbnail);
          if (blob) {
            downloadBlob(blob, downloadFilename);
          }
        } catch (err) {
          console.warn("Event snapshot download failed:", err);
        }
      });

      info.appendChild(timeEl);
      info.appendChild(textEl);
      if (index === 0) {
        const discordEl = document.createElement("div");
        discordEl.className = "event-discord-status";
        discordEl.textContent = `Discord: ${lastDiscordStatus}`;
        info.appendChild(discordEl);
      }
      row.appendChild(img);
      row.appendChild(info);
      row.appendChild(downloadLink);
      eventListEl.appendChild(row);
    });
  }

  function clearLog() {
    events = [];
    snapshotBlobsById.clear();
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

    const header = ["timestamp", "time", "video_time_s", "violations_in_frame", "person_type", "message"];
    const rows = events.map((ev) =>
      [
        escapeCsvCell(ev.timestamp),
        escapeCsvCell(ev.timeLabel),
        escapeCsvCell(ev.videoTime !== null && ev.videoTime !== undefined ? ev.videoTime : ""),
        escapeCsvCell(ev.violations),
        escapeCsvCell(ev.personType || "person"),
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

  // ---- Session recording (live camera only) ----

  let mediaRecorder = null;
  let recordedChunks = [];
  let recordCanvas = null;
  let recordCtx = null;
  let recordDrawTimer = null;
  let recordStatusTimer = null;
  let recordStartMs = 0;
  let recordMimeType = "video/webm";
  let lastRecordingBlob = null;
  let lastRecordingFilename = "";

  function getSupportedRecordMimeType() {
    if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
      return "";
    }
    const candidates = [
      "video/webm;codecs=vp9",
      "video/webm;codecs=vp8",
      "video/webm",
      "video/mp4",
    ];
    for (const type of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(type)) return type;
      } catch {
        // Ignore unsupported check errors
      }
    }
    return "";
  }

  function buildRecordingFilename(date, mimeType) {
    const y = date.getFullYear();
    const m = pad2(date.getMonth() + 1);
    const d = pad2(date.getDate());
    const hh = pad2(date.getHours());
    const mm = pad2(date.getMinutes());
    const ss = pad2(date.getSeconds());
    const ext = mimeType && mimeType.includes("mp4") ? "mp4" : "webm";
    return `safetyzone_session_${y}${m}${d}_${hh}${mm}${ss}.${ext}`;
  }

  function formatDurationMmSs(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${pad2(mins)}:${pad2(secs)}`;
  }

  function triggerRecordingDownload(blob, filename) {
    try {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke errors
        }
      }, RECORD_URL_REVOKE_MS);
    } catch (err) {
      console.warn("Could not trigger recording download:", err);
    }
  }

  function drawRecordingFrame() {
    if (!recordCanvas || !recordCtx || !video.videoWidth || !video.videoHeight) return;
    try {
      const w = recordCanvas.width;
      const h = recordCanvas.height;
      recordCtx.drawImage(video, 0, 0, w, h);
      drawSceneOnContext(recordCtx, w, h);

      // Top-left status bar: SAFE/ALERT, clock time, violation count
      const barText = `${latestAlert ? "ALERT" : "SAFE"}  ${formatTime24(new Date())}  Violations: ${violationTotal}`;
      recordCtx.font = "600 13px system-ui, 'Segoe UI', Arial, sans-serif";
      const textWidth = recordCtx.measureText(barText).width;
      recordCtx.fillStyle = "rgba(18, 20, 22, 0.85)";
      recordCtx.fillRect(8, 8, textWidth + 16, 26);

      recordCtx.fillStyle = latestAlert ? COLOR_ALERT : "#2e8b57";
      recordCtx.fillText(latestAlert ? "ALERT" : "SAFE", 16, 25);
      const statusWidth = recordCtx.measureText(latestAlert ? "ALERT" : "SAFE").width;
      recordCtx.fillStyle = COLOR_TEXT_LIGHT;
      recordCtx.fillText(
        `  ${formatTime24(new Date())}  Violations: ${violationTotal}`,
        16 + statusWidth,
        25
      );

      // 6px red border while alert is active
      if (latestAlert) {
        recordCtx.strokeStyle = COLOR_ALERT;
        recordCtx.lineWidth = 6;
        recordCtx.strokeRect(3, 3, w - 6, h - 6);
      }
    } catch (err) {
      console.warn("Recording frame draw error:", err);
    }
  }

  function startSessionRecording() {
    try {
      if (chkRecordSession && !chkRecordSession.checked) return;
      if (sourceType !== "camera" || !video.videoWidth || !video.videoHeight) return;
      if (mediaRecorder && mediaRecorder.state === "recording") return;

      if (!recordCanvas) {
        recordCanvas = document.createElement("canvas");
        recordCtx = recordCanvas.getContext("2d");
      }

      if (
        typeof MediaRecorder === "undefined" ||
        typeof recordCanvas.captureStream !== "function"
      ) {
        if (recordingStatusEl) {
          recordingStatusEl.textContent = "Recording is not supported in this browser.";
          recordingStatusEl.hidden = false;
        }
        return;
      }

      const scale = Math.min(1, RECORD_MAX_WIDTH / video.videoWidth);
      recordCanvas.width = Math.round(video.videoWidth * scale);
      recordCanvas.height = Math.round(video.videoHeight * scale);

      drawRecordingFrame();
      const stream = recordCanvas.captureStream(RECORD_FPS);
      recordMimeType = getSupportedRecordMimeType();
      const options = { videoBitsPerSecond: RECORD_BITRATE };
      if (recordMimeType) options.mimeType = recordMimeType;

      recordedChunks = [];
      mediaRecorder = new MediaRecorder(stream, options);
      const activeMime = mediaRecorder.mimeType || recordMimeType || "video/webm";

      mediaRecorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          recordedChunks.push(event.data);
        }
      };

      mediaRecorder.onstop = () => {
        try {
          if (recordedChunks.length > 0) {
            const blob = new Blob(recordedChunks, { type: activeMime });
            const filename = buildRecordingFilename(new Date(), activeMime);
            lastRecordingBlob = blob;
            lastRecordingFilename = filename;
            triggerRecordingDownload(blob, filename);
            const sizeMb = (blob.size / (1024 * 1024)).toFixed(2);
            if (recordingStatusEl) {
              recordingStatusEl.textContent =
                `Session video saved: ${filename} (${sizeMb} MB). ` +
                "If it did not download, press Download session video.";
              recordingStatusEl.hidden = false;
            }
            if (btnDownloadRecording) btnDownloadRecording.hidden = false;
          }
        } catch (err) {
          console.warn("Error finalizing recording:", err);
        } finally {
          recordedChunks = [];
        }
      };

      mediaRecorder.start(RECORD_TIMESLICE_MS);
      recordStartMs = Date.now();

      if (recordDrawTimer) clearInterval(recordDrawTimer);
      recordDrawTimer = setInterval(drawRecordingFrame, Math.round(1000 / RECORD_FPS));

      if (recordStatusTimer) clearInterval(recordStatusTimer);
      if (recordingStatusEl) {
        recordingStatusEl.textContent = "Recording session video 00:00";
        recordingStatusEl.hidden = false;
      }
      recordStatusTimer = setInterval(() => {
        if (recordingStatusEl && mediaRecorder && mediaRecorder.state === "recording") {
          recordingStatusEl.textContent =
            `Recording session video ${formatDurationMmSs(Date.now() - recordStartMs)}`;
        }
      }, 1000);
    } catch (err) {
      console.warn("Could not start session recording:", err);
      if (recordingStatusEl) {
        recordingStatusEl.textContent = "Recording is not supported in this browser.";
        recordingStatusEl.hidden = false;
      }
    }
  }

  function stopSessionRecording() {
    try {
      if (recordDrawTimer) {
        clearInterval(recordDrawTimer);
        recordDrawTimer = null;
      }
      if (recordStatusTimer) {
        clearInterval(recordStatusTimer);
        recordStatusTimer = null;
      }
      if (mediaRecorder && mediaRecorder.state !== "inactive") {
        mediaRecorder.stop();
      }
    } catch (err) {
      console.warn("Error stopping session recording:", err);
    }
  }

  function downloadLastRecording() {
    if (lastRecordingBlob && lastRecordingFilename) {
      triggerRecordingDownload(lastRecordingBlob, lastRecordingFilename);
    }
  }

  window.addEventListener("beforeunload", (event) => {
    if (mediaRecorder && mediaRecorder.state === "recording") {
      event.preventDefault();
      event.returnValue = "";
    }
  });

  btnCloseZone.addEventListener("click", closeZone);
  btnClearZone.addEventListener("click", clearZone);

  function updateSendAlertHint() {
    if (!sendAlertHintEl) return;
    const showHint =
      sourceType === "camera" &&
      systemRunning &&
      Boolean(chkSendAlert && !chkSendAlert.checked);
    sendAlertHintEl.hidden = !showHint;
  }

  function sendTestAlert() {
    if (!video.videoWidth || !video.videoHeight) {
      setDiscordStatus("FAILED (no active video frame)");
      return;
    }
    const now = new Date();
    const caption = `Test alert from Safety Zone at ${formatTime24(now)}`;
    const filename = buildSnapshotFilename(now);
    const canvas = drawSnapshotCanvas(SNAPSHOT_WIDTH);
    if (!canvas) {
      setDiscordStatus("FAILED (could not capture frame)");
      return;
    }
    const sendBlob = (blob) => {
      let finalBlob = blob;
      if (!finalBlob) {
        try {
          finalBlob = dataUrlToBlob(canvas.toDataURL("image/jpeg", SNAPSHOT_QUALITY));
        } catch (err) {
          console.warn("Test alert fallback failed:", err);
        }
      }
      if (!finalBlob) {
        setDiscordStatus("FAILED (could not encode frame)");
        return;
      }
      sendDiscordAlert(finalBlob, filename, caption);
    };
    try {
      canvas.toBlob((blob) => sendBlob(blob), "image/jpeg", SNAPSHOT_QUALITY);
    } catch (err) {
      console.warn("Test alert toBlob failed:", err);
      sendBlob(null);
    }
  }

  if (chkSendAlert) {
    chkSendAlert.addEventListener("change", () => {
      saveBooleanPref(SEND_ALERT_STORAGE_KEY, chkSendAlert.checked);
      updateSendAlertHint();
    });
  }
  if (btnTestAlert) {
    btnTestAlert.addEventListener("click", sendTestAlert);
  }
  if (chkAutoDownload) {
    chkAutoDownload.addEventListener("change", () => {
      saveBooleanPref(AUTO_DOWNLOAD_STORAGE_KEY, chkAutoDownload.checked);
    });
  }
  if (chkRecordSession) {
    chkRecordSession.addEventListener("change", () => {
      saveBooleanPref(RECORD_SESSION_STORAGE_KEY, chkRecordSession.checked);
    });
  }
  if (selectAnalysisSpeed) {
    selectAnalysisSpeed.addEventListener("change", () => {
      saveAnalysisSpeed(getAnalysisStepSeconds());
    });
  }
  if (btnDownloadRecording) {
    btnDownloadRecording.addEventListener("click", downloadLastRecording);
  }

  btnClearLog.addEventListener("click", clearLog);
  if (btnDownloadSummary) btnDownloadSummary.addEventListener("click", downloadSummaryCsv);
  btnDownloadCsv.addEventListener("click", downloadCsv);
  inputConfidence.addEventListener("input", () => {
    const val = Number(inputConfidence.value);
    confidenceValueEl.textContent = val.toFixed(2);
    saveConfidence(val);
  });

  overlay.addEventListener("pointerdown", handleCanvasPointerDown);
  video.addEventListener("loadedmetadata", syncOverlaySize);
  video.addEventListener("playing", syncOverlaySize);
  video.addEventListener("resize", syncOverlaySize);
  window.addEventListener("resize", syncOverlaySize);
  window.addEventListener("orientationchange", syncOverlaySize);

  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(syncOverlaySize);
    observer.observe(video);
  }

  // Initial load from localStorage
    if (chkSendAlert) {
      chkSendAlert.checked = loadBooleanPref(SEND_ALERT_STORAGE_KEY, true);
    }
    updateSendAlertHint();
  if (chkAutoDownload) {
    chkAutoDownload.checked = loadBooleanPref(AUTO_DOWNLOAD_STORAGE_KEY, false);
  }
  if (chkRecordSession) {
    chkRecordSession.checked = loadBooleanPref(RECORD_SESSION_STORAGE_KEY, true);
  }
  if (selectAnalysisSpeed) {
    selectAnalysisSpeed.value = String(loadAnalysisSpeed());
  }

  const savedConfidence = loadConfidence();
  const initialConfidence =
    savedConfidence !== null ? savedConfidence : DEFAULT_LIVE_CONFIDENCE;
  inputConfidence.value = String(initialConfidence);
  confidenceValueEl.textContent = initialConfidence.toFixed(2);

  // ---- Authorized person (face enrollment & IoU tracking) ----

  let ownerProfile = null;
  let trackedPeople = [];
  let nextTrackId = 1;
  let enrollInProgress = false;
  let lastFaceDebugStatus = "none";
  let lastFaceDebugSim = 0;

  function isOwnerEnrolled() {
    return Boolean(
      ownerProfile &&
        Array.isArray(ownerProfile.embeddings) &&
        ownerProfile.embeddings.length > 0
    );
  }

  function loadOwnerProfile() {
    try {
      const raw = localStorage.getItem(ENROLL_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed.name === "string" &&
        Array.isArray(parsed.embeddings) &&
        parsed.embeddings.length > 0
      ) {
        return parsed;
      }
      return null;
    } catch (err) {
      return null;
    }
  }

  function saveOwnerProfile(profile) {
    try {
      localStorage.setItem(ENROLL_STORAGE_KEY, JSON.stringify(profile));
      return true;
    } catch (err) {
      return false;
    }
  }

  function deleteOwnerProfile() {
    try {
      localStorage.removeItem(ENROLL_STORAGE_KEY);
    } catch (err) {
      // ignore
    }
    ownerProfile = null;
    trackedPeople = [];
    lastFaceDebugStatus = "none";
    lastFaceDebugSim = 0;
    updateEnrollUI();
    updateDebugLine();
  }

  function setEnrollStatus(msg) {
    if (!enrollStatusEl) return;
    if (msg) {
      enrollStatusEl.textContent = msg;
      enrollStatusEl.hidden = false;
    } else {
      enrollStatusEl.textContent = "";
      enrollStatusEl.hidden = true;
    }
  }

  function updateEnrollUI() {
    const enrolled = isOwnerEnrolled();
    if (enrollBadgeEl) {
      enrollBadgeEl.hidden = !enrolled;
      if (enrolled) enrollBadgeEl.textContent = OWNER_ID;
    }
    if (btnDeleteFace) btnDeleteFace.hidden = !enrolled;
    if (inputOwnerName && enrolled) {
      inputOwnerName.value = ownerProfile.name;
    }
    if (btnEnrollFace) {
      btnEnrollFace.disabled =
        enrollInProgress || !(chkFaceConsent && chkFaceConsent.checked);
    }
    if (enrolled) {
      setEnrollStatus(`${OWNER_ID} • ${ownerProfile.name} (enrolled)`);
    } else if (!enrollInProgress) {
      setEnrollStatus("");
    }
  }

  async function captureEnrollSample() {
    const targetWidth = Math.min(ENROLLED_FRAME_WIDTH, video.videoWidth);
    const targetHeight = Math.max(
      1,
      Math.round((targetWidth / video.videoWidth) * video.videoHeight)
    );
    captureCanvas.width = targetWidth;
    captureCanvas.height = targetHeight;
    captureCtx.drawImage(video, 0, 0, targetWidth, targetHeight);
    const blob = await new Promise((resolve) =>
      captureCanvas.toBlob(resolve, "image/jpeg", 0.85)
    );
    if (!blob) throw new Error("Could not capture frame");
    const formData = new FormData();
    formData.append("file", blob, "enroll.jpg");
    const response = await fetch("/api/enroll", {
      method: "POST",
      body: formData,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !Array.isArray(data.embedding)) {
      throw new Error(data.error || "Enrollment failed");
    }
    return data.embedding;
  }

  async function enrollFaceFlow() {
    if (enrollInProgress) return;
    if (!(chkFaceConsent && chkFaceConsent.checked)) {
      setEnrollStatus("Check the consent box first.");
      return;
    }
    const name = inputOwnerName ? inputOwnerName.value.trim() : "";
    if (!name) {
      setEnrollStatus("Enter your name first.");
      if (inputOwnerName) inputOwnerName.focus();
      return;
    }
    if (video.videoWidth === 0 || video.videoHeight === 0) {
      setEnrollStatus("Start camera or load a video first.");
      return;
    }

    enrollInProgress = true;
    updateEnrollUI();
    const prompts = [
      "Sample 1/3: Look straight at the camera...",
      "Sample 2/3: Turn slightly left...",
      "Sample 3/3: Turn slightly right...",
    ];
    const embeddings = [];

    try {
      for (let i = 0; i < prompts.length; i += 1) {
        setEnrollStatus(prompts[i]);
        await new Promise((r) => setTimeout(r, 900));
        const emb = await captureEnrollSample();
        embeddings.push(emb);
      }
      const profile = { id: OWNER_ID, name, embeddings };
      if (!saveOwnerProfile(profile)) {
        setEnrollStatus("Could not save to localStorage.");
        return;
      }
      ownerProfile = profile;
      trackedPeople = [];
    } catch (err) {
      setEnrollStatus(err.message || "Enrollment failed.");
    } finally {
      enrollInProgress = false;
      updateEnrollUI();
    }
  }

  function computeIoU(a, b) {
    const x1 = Math.max(a.x1, b.x1);
    const y1 = Math.max(a.y1, b.y1);
    const x2 = Math.min(a.x2, b.x2);
    const y2 = Math.min(a.y2, b.y2);
    const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    if (inter <= 0) return 0;
    const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
    const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
    const union = areaA + areaB - inter;
    return union > 0 ? inter / union : 0;
  }

  function updateTrackedPeople(boxes) {
    const now = Date.now();
    const usedTrackIds = new Set();
    const nextTracks = [];
    const alertsToTrigger = [];
    let anyAlert = false;
    let debugStatus = "none";
    let debugSim = 0;

    // Check heavy overlap between any two boxes in this frame
    const heavyOverlap = new Set();
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        if (computeIoU(boxes[i], boxes[j]) >= OVERLAP_RESET_IOU) {
          heavyOverlap.add(i);
          heavyOverlap.add(j);
        }
      }
    }

    boxes.forEach((box, idx) => {
      let bestTrack = null;
      let bestIou = TRACK_IOU_THRESHOLD;
      trackedPeople.forEach((tr) => {
        if (usedTrackIds.has(tr.id)) return;
        const iou = computeIoU(box, tr.box);
        if (iou >= bestIou) {
          bestIou = iou;
          bestTrack = tr;
        }
      });

      const track = bestTrack
        ? { ...bestTrack, box }
        : {
            id: nextTrackId++,
            box,
            identity: "checking",
            unknownStreak: 0,
            firstNoFaceAt: null,
            alertedInZone: false,
          };
      if (bestTrack) usedTrackIds.add(bestTrack.id);

      if (heavyOverlap.has(idx) && track.identity === "owner") {
        track.identity = "checking";
        track.firstNoFaceAt = now;
      }

      const faceStatus = box.face_status || "no_face";
      const sim = typeof box.similarity === "number" ? box.similarity : 0;
      debugStatus = faceStatus;
      debugSim = sim;

      if (track.identity !== "owner") {
        if (faceStatus === "owner") {
          track.identity = "owner";
          track.unknownStreak = 0;
          track.firstNoFaceAt = null;
        } else if (faceStatus === "unknown") {
          track.unknownStreak += 1;
          track.firstNoFaceAt = null;
          if (track.unknownStreak >= UNKNOWN_CONFIRM_COUNT) {
            track.identity = "unknown";
          } else {
            track.identity = "checking";
          }
        } else {
          track.unknownStreak = 0;
          if (box.in_zone) {
            if (track.firstNoFaceAt === null) {
              track.firstNoFaceAt = now;
              track.identity = "checking";
            } else if (now - track.firstNoFaceAt >= UNVERIFIED_GRACE_MS) {
              track.identity = "unverified";
            } else {
              track.identity = "checking";
            }
          } else {
            track.firstNoFaceAt = null;
            track.identity = "checking";
          }
        }
      }

      if (!box.in_zone) {
        track.alertedInZone = false;
      } else if (track.identity === "unknown" || track.identity === "unverified") {
        anyAlert = true;
        if (!track.alertedInZone) {
          track.alertedInZone = true;
          const caption =
            track.identity === "unknown"
              ? "Unknown person in zone"
              : "Unverified person in zone";
          alertsToTrigger.push({
            caption,
            personType: track.identity,
          });
        }
      }

      box._identity = track.identity;
      nextTracks.push(track);
    });

    trackedPeople = nextTracks;
    return { anyAlert, alertsToTrigger, debugStatus, debugSim };
  }

  if (chkFaceConsent) {
    chkFaceConsent.addEventListener("change", updateEnrollUI);
  }
  if (btnEnrollFace) {
    btnEnrollFace.addEventListener("click", enrollFaceFlow);
  }
  if (btnDeleteFace) {
    btnDeleteFace.addEventListener("click", deleteOwnerProfile);
  }

  ownerProfile = loadOwnerProfile();
  updateEnrollUI();

  events = loadEvents();
  violationTotal = events.length;
  updateZoneUI();
  updateStatusUI(false);
  updateDebugLine();
  renderEvents();
})();


(() => {
  "use strict";

  // Named constants for auth, routing, and guided tour
  const OWNER_STORAGE_KEY = "safetyzone_owner_profile_v1";
  const TOUR_GUEST_DISMISSED_KEY = "safetyzone_tour_guest_done_v1";
  const VALID_ROUTES = ["login", "signup", "app", "settings", "history", "help"];

  // Guided tour steps (8 steps)
  const TOUR_STEPS = [
    {
      selector: "#view-app",
      title: "Welcome",
      body: "This app watches a camera or video and alerts you when someone steps into your danger zone.",
    },
    {
      selector: "#tour-step-source",
      title: "Choose a source",
      body: "Click Start camera for live monitoring or Upload video to check a recorded clip.",
    },
    {
      selector: "#viewport",
      title: "Draw the danger zone",
      body: "Tap on the video to place points around the floor area where feet should not step.",
    },
    {
      selector: "#btn-close-zone",
      title: "Close zone",
      body: "Click Close zone after placing at least 3 points to lock in the polygon.",
    },
    {
      selector: "#enroll-panel",
      title: "Enroll my face (optional)",
      body: "Save your face in this browser so the system marks you as safe instead of an intruder.",
    },
    {
      selector: "#btn-test-alert",
      title: "Discord alerts",
      body: "Open Settings, paste your Discord webhook URL, and use Send test alert to verify it.",
    },
    {
      selector: "#btn-start-system",
      title: "Start system",
      body: "Click Start system to begin checking frames for people inside the zone.",
    },
    {
      selector: "#status-strip",
      title: "Read results and download",
      body: "Watch Status, Violations, Last events, and use Download CSV or session video anytime.",
    },
  ];

  // State
  let supabaseClient = null;
  let currentSession = null;
  let currentProfile = null;
  let isGuestMode = false;
  let historyEventsCache = [];
  let tourIndex = 0;

  // Expose access token getter for /api/notify
  window.__szGetAccessToken = () =>
    currentSession && currentSession.access_token ? currentSession.access_token : null;

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function showMessage(el, text, isError = false) {
    if (!el) return;
    el.textContent = text;
    el.hidden = !text;
    el.classList.toggle("hint-error", Boolean(isError));
  }

  function getRouteFromHash() {
    const raw = (window.location.hash || "").replace(/^#\/?/, "").trim().toLowerCase();
    return VALID_ROUTES.includes(raw) ? raw : "";
  }

  function navigate(route) {
    window.location.hash = `#${route}`;
  }

  function updateHeaderUI() {
    const userNameEl = $("header-user-name");
    const logoutBtn = $("btn-logout");
    const navHistory = $("btn-nav-history");
    const navSettings = $("btn-nav-settings");
    const guestBanner = $("guest-banner");
    const btnTestAlert = $("btn-test-alert");

    if (currentSession && currentSession.user) {
      const displayName =
        (currentProfile && currentProfile.display_name) ||
        currentSession.user.email ||
        "Account";
      if (userNameEl) userNameEl.textContent = displayName;
      if (logoutBtn) logoutBtn.textContent = "Log out";
      if (navHistory) navHistory.disabled = false;
      if (navSettings) navSettings.disabled = false;
      if (guestBanner) guestBanner.hidden = true;
      if (btnTestAlert) btnTestAlert.disabled = false;
    } else {
      if (userNameEl) userNameEl.textContent = isGuestMode ? "Guest" : "Not signed in";
      if (logoutBtn) logoutBtn.textContent = "Log in";
      if (navHistory) navHistory.disabled = true;
      if (navSettings) navSettings.disabled = true;
      if (guestBanner) guestBanner.hidden = !isGuestMode;
      if (btnTestAlert) btnTestAlert.disabled = isGuestMode;
    }
  }

  function renderRoute() {
    let route = getRouteFromHash();
    if (!route) {
      route = currentSession || isGuestMode ? "app" : "login";
    }
    if (route === "help") {
      route = currentSession || isGuestMode ? "app" : "login";
      setTimeout(() => startTour(true), 50);
    }
    if ((route === "settings" || route === "history") && !currentSession) {
      route = "login";
    }

    const views = ["login", "signup", "app", "settings", "history"];
    views.forEach((name) => {
      const el = $(`view-${name}`);
      if (el) el.hidden = name !== route;
    });

    updateHeaderUI();

    if (route === "settings" && currentSession) {
      loadSettingsView();
    } else if (route === "history" && currentSession) {
      loadHistoryView();
    }
  }

  async function initSupabase() {
    try {
      const resp = await fetch("/api/config");
      if (!resp.ok) return;
      const cfg = await resp.json();
      if (!cfg.supabaseUrl || !cfg.supabaseAnonKey || !window.supabase) {
        return;
      }
      supabaseClient = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
      const { data } = await supabaseClient.auth.getSession();
      currentSession = data ? data.session : null;

      if (currentSession) {
        await loadProfile();
      }

      supabaseClient.auth.onAuthStateChange(async (_event, session) => {
        currentSession = session;
        if (session) {
          isGuestMode = false;
          await loadProfile();
        } else {
          currentProfile = null;
        }
        renderRoute();
      });
    } catch {
      // App still works in guest mode if Supabase is unreachable
    }
  }

  async function loadProfile() {
    if (!supabaseClient || !currentSession || !currentSession.user) return;
    try {
      const { data } = await supabaseClient
        .from("profiles")
        .select("user_id, display_name, tour_done")
        .eq("user_id", currentSession.user.id)
        .maybeSingle();

      if (data) {
        currentProfile = data;
      } else {
        const defaultName =
          (currentSession.user.user_metadata && currentSession.user.user_metadata.display_name) ||
          currentSession.user.email?.split("@")[0] ||
          "User";
        await supabaseClient.from("profiles").upsert({
          user_id: currentSession.user.id,
          display_name: defaultName,
          tour_done: false,
        });
        currentProfile = { user_id: currentSession.user.id, display_name: defaultName, tour_done: false };
      }

      if (currentProfile && !currentProfile.tour_done && getRouteFromHash() === "app") {
        startTour(false);
      }
    } catch {
      // Ignore profile load errors so app stays usable
    }
  }

  // Auth form handlers
  const formLogin = $("form-login");
  if (formLogin) {
    formLogin.addEventListener("submit", async (e) => {
      e.preventDefault();
      const msgEl = $("login-message");
      if (!supabaseClient) {
        showMessage(msgEl, "Auth service is not configured. You can continue as guest.", true);
        return;
      }
      const email = $("login-email").value.trim();
      const password = $("login-password").value;
      showMessage(msgEl, "Logging in...");
      const { data, error } = await supabaseClient.auth.signInWithPassword({ email, password });
      if (error) {
        showMessage(msgEl, error.message || "Login failed.", true);
        return;
      }
      currentSession = data.session;
      isGuestMode = false;
      await loadProfile();
      showMessage(msgEl, "");
      navigate("app");
    });
  }

  const btnForgot = $("btn-forgot-password");
  if (btnForgot) {
    btnForgot.addEventListener("click", async () => {
      const msgEl = $("login-message");
      if (!supabaseClient) {
        showMessage(msgEl, "Auth service is not configured.", true);
        return;
      }
      const email = $("login-email").value.trim();
      if (!email) {
        showMessage(msgEl, "Enter your email address first.", true);
        return;
      }
      const { error } = await supabaseClient.auth.resetPasswordForEmail(email, {
        redirectTo: `${window.location.origin}/#login`,
      });
      if (error) {
        showMessage(msgEl, error.message || "Could not send reset email.", true);
      } else {
        showMessage(msgEl, "Password reset email sent. Check your inbox.");
      }
    });
  }

  const formSignup = $("form-signup");
  if (formSignup) {
    formSignup.addEventListener("submit", async (e) => {
      e.preventDefault();
      const msgEl = $("signup-message");
      if (!supabaseClient) {
        showMessage(msgEl, "Auth service is not configured.", true);
        return;
      }
      const name = $("signup-name").value.trim();
      const email = $("signup-email").value.trim();
      const password = $("signup-password").value;
      const repeat = $("signup-password-repeat").value;
      const consent = $("chk-signup-consent").checked;

      if (!consent) {
        showMessage(msgEl, "Please accept the camera and face data consent.", true);
        return;
      }
      if (password !== repeat) {
        showMessage(msgEl, "Passwords do not match.", true);
        return;
      }

      showMessage(msgEl, "Creating account...");
      const { data, error } = await supabaseClient.auth.signUp({
        email,
        password,
        options: { data: { display_name: name } },
      });
      if (error) {
        showMessage(msgEl, error.message || "Sign up failed.", true);
        return;
      }
      if (data.session) {
        currentSession = data.session;
        isGuestMode = false;
        await loadProfile();
        navigate("app");
      } else {
        showMessage(msgEl, "Account created. Check your email to confirm, then log in.");
      }
    });
  }

  const btnGuest = $("btn-continue-guest");
  if (btnGuest) {
    btnGuest.addEventListener("click", () => {
      isGuestMode = true;
      navigate("app");
      if (!localStorage.getItem(TOUR_GUEST_DISMISSED_KEY)) {
        setTimeout(() => startTour(false), 80);
      }
    });
  }

  // Header navigation
  $("btn-nav-app")?.addEventListener("click", () => {
    if (!currentSession && !isGuestMode) isGuestMode = true;
    navigate("app");
  });
  $("btn-nav-history")?.addEventListener("click", () => navigate("history"));
  $("btn-nav-settings")?.addEventListener("click", () => navigate("settings"));
  $("btn-nav-help")?.addEventListener("click", () => {
    if (getRouteFromHash() !== "app") {
      if (!currentSession && !isGuestMode) isGuestMode = true;
      navigate("app");
    }
    setTimeout(() => startTour(true), 80);
  });
  $("btn-logout")?.addEventListener("click", async () => {
    if (currentSession && supabaseClient) {
      await supabaseClient.auth.signOut();
      currentSession = null;
      currentProfile = null;
      isGuestMode = false;
      navigate("login");
    } else {
      navigate("login");
    }
  });

  // Settings view
  async function loadSettingsView() {
    const msgEl = $("settings-message");
    showMessage(msgEl, "");
    if ($("settings-display-name") && currentProfile) {
      $("settings-display-name").value = currentProfile.display_name || "";
    }
    const token = window.__szGetAccessToken();
    if (!token) return;
    try {
      const resp = await fetch("/api/settings/webhook", {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await resp.json();
      const hint = $("webhook-saved-hint");
      if (hint) {
        hint.textContent = data.has_webhook
          ? `Saved webhook ending in ...${data.webhook_last6}`
          : "No webhook saved.";
      }
    } catch {
      showMessage(msgEl, "Could not load webhook status.", true);
    }
  }

  $("btn-save-name")?.addEventListener("click", async () => {
    const msgEl = $("settings-message");
    if (!supabaseClient || !currentSession) return;
    const name = $("settings-display-name").value.trim();
    const { error } = await supabaseClient
      .from("profiles")
      .upsert({ user_id: currentSession.user.id, display_name: name });
    if (error) {
      showMessage(msgEl, "Could not save display name.", true);
    } else {
      if (currentProfile) currentProfile.display_name = name;
      updateHeaderUI();
      showMessage(msgEl, "Display name saved.");
    }
  });

  $("btn-save-webhook")?.addEventListener("click", async () => {
    const msgEl = $("settings-message");
    const token = window.__szGetAccessToken();
    if (!token) return;
    const webhookUrl = $("settings-webhook-url").value.trim();
    try {
      const resp = await fetch("/api/settings/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ webhook_url: webhookUrl }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        showMessage(msgEl, data.error || "Could not save webhook.", true);
        return;
      }
      $("settings-webhook-url").value = "";
      $("webhook-saved-hint").textContent = `Saved webhook ending in ...${data.webhook_last6}`;
      showMessage(msgEl, "Discord webhook saved.");
    } catch {
      showMessage(msgEl, "Could not reach server.", true);
    }
  });

  $("btn-remove-webhook")?.addEventListener("click", async () => {
    const msgEl = $("settings-message");
    const token = window.__szGetAccessToken();
    if (!token) return;
    try {
      const resp = await fetch("/api/settings/webhook", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok) {
        showMessage(msgEl, "Could not remove webhook.", true);
        return;
      }
      $("webhook-saved-hint").textContent = "No webhook saved.";
      showMessage(msgEl, "Webhook removed.");
    } catch {
      showMessage(msgEl, "Could not reach server.", true);
    }
  });

  $("btn-settings-test-alert")?.addEventListener("click", () => {
    const btn = $("btn-test-alert");
    if (btn) btn.click();
    showMessage($("settings-message"), "Test alert triggered. Check your Discord channel.");
  });

  $("btn-settings-delete-face")?.addEventListener("click", () => {
    localStorage.removeItem(OWNER_STORAGE_KEY);
    const delBtn = $("btn-delete-face");
    if (delBtn && !delBtn.hidden) delBtn.click();
    showMessage($("settings-message"), "Face data deleted from this browser.");
  });

  $("btn-delete-account-data")?.addEventListener("click", async () => {
    const msgEl = $("settings-message");
    if (!supabaseClient || !currentSession) return;
    if (!window.confirm("Delete your saved events and profile data? This cannot be undone.")) {
      return;
    }
    try {
      await supabaseClient.from("events").delete().eq("user_id", currentSession.user.id);
      await supabaseClient.from("profiles").delete().eq("user_id", currentSession.user.id);
      localStorage.removeItem(OWNER_STORAGE_KEY);
      showMessage(msgEl, "Your account data has been deleted.");
    } catch {
      showMessage(msgEl, "Could not delete account data.", true);
    }
  });

  // History view
  async function loadHistoryView() {
    const msgEl = $("history-message");
    const token = window.__szGetAccessToken();
    if (!token) return;
    try {
      const resp = await fetch("/api/events", {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await resp.json();
      if (!resp.ok) {
        showMessage(msgEl, data.error || "Could not load history.", true);
        return;
      }
      historyEventsCache = data.events || [];
      renderHistoryTable();
    } catch {
      showMessage(msgEl, "Could not reach server.", true);
    }
  }

  function renderHistoryTable() {
    const tbody = $("history-tbody");
    if (!tbody) return;
    const filter = $("history-filter")?.value || "all";
    const filtered = historyEventsCache.filter((row) => {
      if (filter === "all") return true;
      const isKnown = (row.person_type || "").toLowerCase().includes("known") ||
        (row.person_type || "").toLowerCase().includes("owner");
      return filter === "known" ? isKnown : !isKnown;
    });

    if (!filtered.length) {
      tbody.innerHTML = '<tr><td colspan="5">No matching events.</td></tr>';
      return;
    }

    tbody.innerHTML = filtered
      .map((row) => {
        const dateStr = row.created_at ? new Date(row.created_at).toLocaleString() : "-";
        const videoTime = row.video_time_s != null ? `${Number(row.video_time_s).toFixed(1)}s` : "-";
        return `<tr>
          <td>${dateStr}</td>
          <td>${row.event_time || "-"}</td>
          <td>${row.person_type || "-"}</td>
          <td>${row.source || "-"}</td>
          <td>${videoTime}</td>
        </tr>`;
      })
      .join("");
  }

  $("history-filter")?.addEventListener("change", renderHistoryTable);

  $("btn-download-history-csv")?.addEventListener("click", () => {
    const headers = ["created_at", "event_time", "person_type", "source", "video_time_s"];
    const lines = [headers.join(",")];
    historyEventsCache.forEach((row) => {
      lines.push(
        headers
          .map((h) => `"${String(row[h] ?? "").replace(/"/g, '""')}"`)
          .join(",")
      );
    });
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "safetyzone_history.csv";
    a.click();
    URL.revokeObjectURL(url);
  });

  // Guided Tour
  function clearTourHighlight() {
    document.querySelectorAll(".tour-highlight").forEach((el) => {
      el.classList.remove("tour-highlight");
    });
  }

  function positionTourTooltip(targetEl) {
    const tooltip = $("tour-tooltip");
    if (!tooltip || !targetEl) return;
    const rect = targetEl.getBoundingClientRect();
    const top = Math.min(window.innerHeight - 220, Math.max(16, rect.bottom + 12));
    const left = Math.min(window.innerWidth - 340, Math.max(16, rect.left));
    tooltip.style.top = `${top}px`;
    tooltip.style.left = `${left}px`;
  }

  function renderTourStep() {
    const step = TOUR_STEPS[tourIndex];
    if (!step) return;
    clearTourHighlight();

    const target = document.querySelector(step.selector) || $("view-app");
    if (target) {
      target.classList.add("tour-highlight");
      target.scrollIntoView({ behavior: "smooth", block: "nearest" });
      positionTourTooltip(target);
    }

    $("tour-step-badge").textContent = `Step ${tourIndex + 1} of ${TOUR_STEPS.length}`;
    $("tour-title").textContent = step.title;
    $("tour-body").textContent = step.body;
    $("btn-tour-back").disabled = tourIndex === 0;
    $("btn-tour-next").textContent = tourIndex === TOUR_STEPS.length - 1 ? "Finish" : "Next";
  }

  function startTour(force) {
    if (!force && currentProfile && currentProfile.tour_done) return;
    tourIndex = 0;
    $("tour-backdrop").hidden = false;
    $("tour-tooltip").hidden = false;
    renderTourStep();
  }

  async function closeTour(markDone) {
    clearTourHighlight();
    $("tour-backdrop").hidden = true;
    $("tour-tooltip").hidden = true;
    if (markDone) {
      if (currentSession && supabaseClient) {
        await supabaseClient
          .from("profiles")
          .upsert({ user_id: currentSession.user.id, tour_done: true });
        if (currentProfile) currentProfile.tour_done = true;
      } else {
        localStorage.setItem(TOUR_GUEST_DISMISSED_KEY, "1");
      }
    }
  }

  $("btn-tour-next")?.addEventListener("click", () => {
    if (tourIndex < TOUR_STEPS.length - 1) {
      tourIndex += 1;
      renderTourStep();
    } else {
      closeTour(true);
    }
  });
  $("btn-tour-back")?.addEventListener("click", () => {
    if (tourIndex > 0) {
      tourIndex -= 1;
      renderTourStep();
    }
  });
  $("btn-tour-skip")?.addEventListener("click", () => closeTour(false));
  $("btn-tour-dont-show")?.addEventListener("click", () => closeTour(true));

  window.addEventListener("hashchange", renderRoute);

  initSupabase().then(renderRoute);
})();
