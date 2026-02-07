# backend/sip_detector.py
#
# YOLO-based sip detector that runs on the Qualcomm NPU.
#
# HOW IT WORKS:
#   1. When the hydration timer fires, the backend calls wait_for_sip().
#   2. This opens the webcam and shows a window: "TAKE A SIP TO CONTINUE".
#   3. YOLO detects a person and a drink (bottle / cup / wine glass).
#   4. When the drink overlaps with the person's mouth zone --> sip detected.
#   5. The window closes itself.  There is NO other way to close it.
#
# HARDWARE:
#   The YOLO model runs through ONNX Runtime.  The execution provider
#   priority is:  QNN (NPU) --> DirectML (GPU) --> CPU.
#   On a Snapdragon laptop the QNN provider will be used, so you should
#   see an NPU spike in Task Manager every time the hydration check runs.

import cv2
import numpy as np
import onnxruntime as ort
import threading
import time
import os
from pathlib import Path


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

# Path to the YOLO model.
# IMPORTANT: We use a relative path ("yolo11n.onnx") instead of an absolute
# path because the Qualcomm QNN SDK can silently fail when the path contains
# spaces (e.g. "vital sync").  The relative path works because uvicorn is
# started from the project root.  We fall back to the absolute path only
# if the relative path does not exist (e.g. different working directory).
_RELATIVE_MODEL = "yolo11n.onnx"
_ABSOLUTE_MODEL = Path(__file__).parent.parent / "yolo11n.onnx"

if os.path.exists(_RELATIVE_MODEL):
    MODEL_PATH = _RELATIVE_MODEL
else:
    MODEL_PATH = str(_ABSOLUTE_MODEL)

# YOLO input resolution
AI_INPUT_SIZE = (640, 640)

# Detection thresholds
CONFIDENCE_THRESHOLD = 0.4
IOU_THRESHOLD = 0.45

# Only run YOLO every N-th frame (saves CPU/NPU while keeping responsiveness)
SKIP_FRAMES = 3

# COCO class IDs for drinkable objects
#   0  = Person (needed to locate the face/mouth zone)
#   39 = Bottle
#   41 = Cup
#   46 = Wine Glass
SIP_OBJECTS = [39, 41, 46]

# What fraction of the person bounding box (from the top) counts as the
# "mouth zone".  A bottle overlapping this zone = sip detected.
FACE_HEIGHT_RATIO = 0.35

# Name shown in the CV2 window title bar
WINDOW_NAME = "VitalSync - Hydration Check"


# ---------------------------------------------------------------------------
# SipDetector class
# ---------------------------------------------------------------------------

class SipDetector:
    """
    Encapsulates the YOLO model and provides a blocking wait_for_sip()
    method that opens the webcam and waits until the user takes a sip.

    Usage:
        detector = SipDetector()
        stop_event = threading.Event()
        detected = detector.wait_for_sip(stop_event)
    """

    def __init__(self):
        # ONNX Runtime inference session (loaded lazily on first use)
        self._session = None
        self._input_name = None
        self._loaded = False

        # Protects _load_model from being called simultaneously
        self._lock = threading.Lock()

    # ------------------------------------------------------------------
    # Model loading
    # ------------------------------------------------------------------

    def _load_model(self) -> bool:
        """
        Load the YOLO ONNX model.  Called once (lazily) on the first
        hydration check.  Returns True on success, False on failure.
        """
        if self._loaded:
            return True

        with self._lock:
            # Double-check after acquiring the lock (another thread might
            # have loaded the model while we were waiting).
            if self._loaded:
                return True

            # Use the same path and provider setup as app.py (which works
            # with the NPU).  The key is:
            #   1. Use a relative path (avoids QNN issues with spaces)
            #   2. List only providers that are actually available
            model_path = MODEL_PATH
            print(f"[Sip Detector] Loading model: {model_path}")
            print(f"[Sip Detector] CWD: {os.getcwd()}")
            print(f"[Sip Detector] Available providers: {ort.get_available_providers()}")

            try:
                # Priority order: NPU (QNN) -> CPU
                # This matches app.py line 24.  DmlExecutionProvider is
                # intentionally omitted because it is not installed.
                providers = [
                    "QNNExecutionProvider",
                    "CPUExecutionProvider",
                ]
                self._session = ort.InferenceSession(
                    model_path, providers=providers
                )
                self._input_name = self._session.get_inputs()[0].name

                active_provider = self._session.get_providers()[0]
                print(f"[Sip Detector] Model loaded.  Running on: {active_provider}")

                self._loaded = True
                return True

            except Exception as exc:
                print(f"[Sip Detector] Failed to load model: {exc}")
                return False

    # ------------------------------------------------------------------
    # Image pre-processing
    # ------------------------------------------------------------------

    @staticmethod
    def _prepare_image(frame):
        """Resize and normalize a webcam frame for YOLO input."""
        resized = cv2.resize(frame, AI_INPUT_SIZE)
        rgb = cv2.cvtColor(resized, cv2.COLOR_BGR2RGB)
        normalized = rgb.astype(np.float32) / 255.0
        blob = np.expand_dims(normalized.transpose(2, 0, 1), axis=0)
        return blob

    # ------------------------------------------------------------------
    # YOLO output parsing
    # ------------------------------------------------------------------

    @staticmethod
    def _process_yolo(outputs, img_w, img_h):
        """
        Parse raw YOLO output into a list of detection dicts:
          [{"box": [x1, y1, x2, y2], "score": float, "class_id": int}, ...]
        """
        output = outputs[0][0].transpose()
        rows = output[np.max(output[:, 4:], axis=1) > CONFIDENCE_THRESHOLD]

        boxes, scores, class_ids = [], [], []

        for row in rows:
            class_scores = row[4:]
            class_id = np.argmax(class_scores)
            max_score = class_scores[class_id]

            xc, yc, w, h = row[0], row[1], row[2], row[3]

            x1 = int((xc - w / 2) * img_w / AI_INPUT_SIZE[0])
            y1 = int((yc - h / 2) * img_h / AI_INPUT_SIZE[1])
            x2 = int((xc + w / 2) * img_w / AI_INPUT_SIZE[0])
            y2 = int((yc + h / 2) * img_h / AI_INPUT_SIZE[1])

            boxes.append([x1, y1, x2 - x1, y2 - y1])
            scores.append(float(max_score))
            class_ids.append(int(class_id))

        if len(boxes) == 0:
            return []

        keep = cv2.dnn.NMSBoxes(
            boxes, scores, CONFIDENCE_THRESHOLD, IOU_THRESHOLD
        )

        results = []
        for i in keep:
            x, y, w, h = boxes[i]
            results.append(
                {
                    "box": [x, y, x + w, y + h],
                    "score": scores[i],
                    "class_id": class_ids[i],
                }
            )
        return results

    # ------------------------------------------------------------------
    # Sip detection logic
    # ------------------------------------------------------------------

    @staticmethod
    def _check_sip(detections) -> bool:
        """
        Return True if a sip is currently happening.

        A "sip" means:
          1. A person is visible (class 0).
          2. A drink object is visible (class 39 / 41 / 46).
          3. The drink overlaps with the upper portion (mouth zone) of the
             person's bounding box.
        """
        person_box = None
        bottle_box = None

        for det in detections:
            cls = det["class_id"]
            box = det["box"]

            if cls == 0:
                # Keep the largest person (closest to camera)
                area = (box[2] - box[0]) * (box[3] - box[1])
                if person_box is None:
                    person_box = box
                else:
                    old_area = (
                        (person_box[2] - person_box[0])
                        * (person_box[3] - person_box[1])
                    )
                    if area > old_area:
                        person_box = box

            elif cls in SIP_OBJECTS:
                bottle_box = box

        if person_box is None or bottle_box is None:
            return False

        # Define the "mouth zone" = top FACE_HEIGHT_RATIO of the person box
        px1, py1, px2, py2 = person_box
        face_bottom = py1 + int((py2 - py1) * FACE_HEIGHT_RATIO)

        # Check if the drink overlaps with the mouth zone
        bx1, by1, bx2, by2 = bottle_box

        x_left = max(px1, bx1)
        y_top = max(py1, by1)
        x_right = min(px2, bx2)
        y_bottom = min(face_bottom, by2)

        return x_right > x_left and y_bottom > y_top

    # ------------------------------------------------------------------
    # Drawing helpers
    # ------------------------------------------------------------------

    def _draw_detections(self, frame, detections):
        """Draw bounding boxes and labels on the frame."""
        for det in detections:
            box = det["box"]
            cls = det["class_id"]

            if cls == 0:
                # Person -- thin white box + blue mouth zone
                cv2.rectangle(
                    frame,
                    (box[0], box[1]),
                    (box[2], box[3]),
                    (255, 255, 255),
                    1,
                )
                face_bottom = box[1] + int(
                    (box[3] - box[1]) * FACE_HEIGHT_RATIO
                )
                cv2.rectangle(
                    frame,
                    (box[0], box[1]),
                    (box[2], face_bottom),
                    (255, 0, 0),
                    2,
                )

            elif cls in SIP_OBJECTS:
                # Drink -- cyan box with label
                cv2.rectangle(
                    frame,
                    (box[0], box[1]),
                    (box[2], box[3]),
                    (0, 255, 255),
                    2,
                )
                cv2.putText(
                    frame,
                    "Drink",
                    (box[0], box[1] - 5),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.5,
                    (0, 255, 255),
                    1,
                )

    # ------------------------------------------------------------------
    # Main blocking method: wait for a sip
    # ------------------------------------------------------------------

    def wait_for_sip(
        self,
        stop_event: threading.Event,
        timeout_seconds: int = 300,
    ) -> bool:
        """
        Open the webcam, show a window, and BLOCK until a sip is detected.

        The window cannot be closed by the user.  If they try to close it,
        it immediately re-opens.  The ONLY way to dismiss it is to take
        a sip in front of the camera.

        Args:
            stop_event:      Set this to force-stop (e.g. session ended).
            timeout_seconds: Max wait before giving up (default 5 minutes).

        Returns:
            True  -- sip was detected.
            False -- timed out, session ended, or an error occurred.
        """
        # --- Load model (once) ---
        if not self._load_model():
            print("[Sip Detector] Model not available -- skipping sip check")
            return False

        # --- Open webcam ---
        cap = cv2.VideoCapture(0)
        if not cap.isOpened():
            print("[Sip Detector] Cannot open webcam -- skipping sip check")
            return False

        cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
        cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)

        # Let the camera warm up (auto-exposure, white balance, etc.)
        for _ in range(10):
            cap.read()

        print("[Sip Detector] Webcam open.  Waiting for sip...")

        # --- Create the window (always on top, not closable) ---
        cv2.namedWindow(WINDOW_NAME, cv2.WINDOW_NORMAL)
        cv2.setWindowProperty(WINDOW_NAME, cv2.WND_PROP_TOPMOST, 1)
        cv2.resizeWindow(WINDOW_NAME, 800, 600)

        # --- Detection loop ---
        frame_count = 0
        detections = []
        was_sipping = False
        sip_detected = False
        start_time = time.time()

        while not stop_event.is_set():
            # Timeout check
            elapsed = time.time() - start_time
            if elapsed > timeout_seconds:
                print("[Sip Detector] Timeout reached -- giving up")
                break

            ret, frame = cap.read()
            if not ret:
                continue

            img_h, img_w = frame.shape[:2]
            frame_count += 1

            # --- Run YOLO every N frames ---
            if frame_count % SKIP_FRAMES == 0:
                blob = self._prepare_image(frame)
                outputs = self._session.run(None, {self._input_name: blob})
                detections = self._process_yolo(outputs, img_w, img_h)

            # --- Draw detections ---
            self._draw_detections(frame, detections)

            # --- Check for sip ---
            is_sipping = self._check_sip(detections)

            if is_sipping and not was_sipping:
                # A new sip just started!
                sip_detected = True
                print("[Sip Detector] SIP DETECTED!")

                # Show green "success" feedback for 1 second
                cv2.putText(
                    frame,
                    "SIP DETECTED!",
                    (20, 100),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    1.5,
                    (0, 255, 0),
                    3,
                )
                cv2.rectangle(
                    frame, (0, 0), (img_w, img_h), (0, 255, 0), 5
                )
                cv2.imshow(WINDOW_NAME, frame)
                cv2.waitKey(1000)
                break

            was_sipping = is_sipping

            # --- Draw instruction text ---
            cv2.putText(
                frame,
                "TAKE A SIP TO CONTINUE",
                (20, 40),
                cv2.FONT_HERSHEY_SIMPLEX,
                1.0,
                (0, 200, 255),
                2,
            )

            elapsed_int = int(elapsed)
            cv2.putText(
                frame,
                f"Waiting: {elapsed_int}s",
                (img_w - 200, 30),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.7,
                (200, 200, 200),
                2,
            )

            cv2.imshow(WINDOW_NAME, frame)

            # --- Prevent the user from closing the window ---
            cv2.waitKey(1)
            try:
                visible = cv2.getWindowProperty(
                    WINDOW_NAME, cv2.WND_PROP_VISIBLE
                )
                if visible < 1:
                    # User closed the window -- reopen it immediately
                    cv2.namedWindow(WINDOW_NAME, cv2.WINDOW_NORMAL)
                    cv2.setWindowProperty(
                        WINDOW_NAME, cv2.WND_PROP_TOPMOST, 1
                    )
                    cv2.resizeWindow(WINDOW_NAME, 800, 600)
            except cv2.error:
                # Window property check failed -- recreate the window
                cv2.namedWindow(WINDOW_NAME, cv2.WINDOW_NORMAL)
                cv2.setWindowProperty(WINDOW_NAME, cv2.WND_PROP_TOPMOST, 1)
                cv2.resizeWindow(WINDOW_NAME, 800, 600)

        # --- Cleanup ---
        cap.release()
        try:
            cv2.destroyWindow(WINDOW_NAME)
        except cv2.error:
            pass

        return sip_detected
