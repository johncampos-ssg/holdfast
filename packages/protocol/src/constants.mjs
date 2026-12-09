// Protocol facts for the Photon P1 in LAN mode. Source: modrzew/hass-anycubic-photon-p1 docs/protocol.md (MIT),
// plus what we saw on a real P1 (firmware 5.0.7.5, model 131).
export const HTTP_PORT = 18910;
export const CAMERA_PORT = 18088;
export const DID = "holdfast";                       // our client name in the /ctrl handshake
export const TOPIC_BASE = "anycubic/anycubicCloud/v1";
export const PROVEN = { modelIds: [131], firmware: ["5.0.7.5"] };

// Every message Holdfast may ever send: "<subtopic>/<type>/<action>". Never on this list, whatever the caller asks:
// file delete, OTA, axis moves, release-film reset, print ignore / re-detect, heater control, UV exposure tests.
export const ALLOWED = new Set([
  "status/status/query", "status/lanInfo/query", "status/autoOperation/getStatus",
  "print/print/query", "light/light/query", "peripherie/peripherie/query", "releaseFilm/releaseFilm/get",
  "properties/properties/read", "file/file/listLocal", "file/file/listUdisk", "file/file/listVideo",
  "video/video/startCapture", "video/video/stopCapture",
  "print/print/pause", "print/print/resume", "print/print/stop",
  "print/print/start",
  "light/light/control",   // the white camera light only (type 3)
]);

// Plain names only: the printer refuses long or odd names.
export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,44}\.pp1$/;

// The safe print-option profile (sent at start when the "safe" preset is chosen). Others are left to the printer.
// platformOffsetComp = "Z bottom compensation": it weakens the bottom layers, which hold the part on the plate.
export const SAFE_TASK_SETTINGS = { dynamicRelease: 0, offLightCompensation: 0, failDetection: 1, resinHeat: 1, camera_timelapse: 1, platformOffsetComp: 0 };

// Replies that mean "done", per action (a real P1 Max answered a good stop with state "stoped", code 601).
export const OK_CODES = { "print/pause": [0, 200, 401], "print/resume": [0, 200, 501, 502], "print/stop": [0, 200, 601, 607] };

// Wi-Fi strength words, using the same cut-offs as the maker's desktop app.
export const wifiWord = (p) => (p < 20 ? "Fair" : p < 50 ? "Weak" : "Good");
export const cToF = (c) => (c * 9) / 5 + 32;
