import cv2
import numpy as np
import onnxruntime as ort
import argparse
import time
import sys

# --- CONFIGURATION ---
MODEL_PATH = "yolo11n.onnx"
AI_INPUT_SIZE = (640, 640)
CONFIDENCE_THRESHOLD = 0.4
IOU_THRESHOLD = 0.45
SKIP_FRAMES = 3 

# COCO IDs
# 0 = Person (We need this to find your face)
# 39, 41, 46 = Bottle, Cup, Wine Glass
SIP_OBJECTS = [39, 41, 46]

WINDOW_NAME = "VitalSync - Sip Detector"

# --- LOAD MODEL ---
def load_model():
    print(f"Loading {MODEL_PATH}...")
    try:
        providers = ['QNNExecutionProvider', 'DmlExecutionProvider', 'CPUExecutionProvider']
        session = ort.InferenceSession(MODEL_PATH, providers=providers)
        print(f"[OK] Success! Running on: {session.get_providers()[0]}")
        return session
    except Exception as e:
        print(f"[ERROR] Error loading model: {e}")
        return None

# --- PROCESS YOLO ---
def process_yolo(outputs, img_w, img_h):
    output = outputs[0][0].transpose()
    rows = output[np.max(output[:, 4:], axis=1) > CONFIDENCE_THRESHOLD]
    
    boxes, scores, class_ids = [], [], []
    
    for row in rows:
        classes_scores = row[4:]
        class_id = np.argmax(classes_scores)
        max_score = classes_scores[class_id]
        
        xc, yc, w, h = row[0], row[1], row[2], row[3]
        
        x1 = int((xc - w/2) * img_w / AI_INPUT_SIZE[0])
        y1 = int((yc - h/2) * img_h / AI_INPUT_SIZE[1])
        x2 = int((xc + w/2) * img_w / AI_INPUT_SIZE[0])
        y2 = int((yc + h/2) * img_h / AI_INPUT_SIZE[1])
        
        boxes.append([x1, y1, x2 - x1, y2 - y1])
        scores.append(float(max_score))
        class_ids.append(int(class_id))
        
    if len(boxes) > 0:
        keep_indices = cv2.dnn.NMSBoxes(boxes, scores, CONFIDENCE_THRESHOLD, IOU_THRESHOLD)
        results = []
        for i in keep_indices:
            x, y, w, h = boxes[i]
            results.append({
                "box": [x, y, x + w, y + h],
                "score": scores[i],
                "class_id": class_ids[i],
            })
        return results
    return []

# --- PREPARE IMAGE ---
def prepare_image(frame):
    resized = cv2.resize(frame, AI_INPUT_SIZE)
    rgb = cv2.cvtColor(resized, cv2.COLOR_BGR2RGB)
    normalized = rgb.astype(np.float32) / 255.0
    blob = np.expand_dims(normalized.transpose(2, 0, 1), axis=0)
    return blob

# --- DETECTION LOOP (shared by both modes) ---
def run_detection(session, hydration_mode=False, timeout_seconds=300):
    """
    Run the webcam-based sip detection loop.

    Two modes:
      - Normal mode (hydration_mode=False):
          Runs forever. Press 'q' or close the window to quit.
          This is the original standalone behavior.

      - Hydration mode (hydration_mode=True):
          Called by the backend when it is time to hydrate.
          The window CANNOT be closed. The ONLY way to dismiss it is
          to take a sip. Exits with code 0 on sip, code 1 on timeout.
    """
    input_name = session.get_inputs()[0].name
    cap = cv2.VideoCapture(0)
    cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)

    if not cap.isOpened():
        print("Cannot open webcam", flush=True)
        return 1

    print("Warming up...", flush=True)
    for _ in range(30): cap.read()
    print("Ready.", flush=True)

    # In hydration mode, change the window title and make it always-on-top
    window_name = "VitalSync - Hydration Check" if hydration_mode else WINDOW_NAME
    if hydration_mode:
        cv2.namedWindow(window_name, cv2.WINDOW_NORMAL)
        cv2.setWindowProperty(window_name, cv2.WND_PROP_TOPMOST, 1)
        cv2.resizeWindow(window_name, 800, 600)

    frame_count = 0
    detections = []
    prev_time = time.time()

    sip_count = 0
    was_sipping = False
    start_time = time.time()

    while True:
        # Timeout check (only in hydration mode)
        elapsed = time.time() - start_time
        if hydration_mode and elapsed > timeout_seconds:
            print("Timeout -- no sip detected", flush=True)
            cap.release()
            cv2.destroyAllWindows()
            return 1

        ret, frame = cap.read()
        if not ret: break

        img_h, img_w = frame.shape[:2]
        frame_count += 1

        try:
            # 1. AI Inference
            if frame_count % SKIP_FRAMES == 0:
                blob = prepare_image(frame)
                outputs = session.run(None, {input_name: blob})
                detections = process_yolo(outputs, img_w, img_h)

            # 2. Logic: Find Person & Bottle
            person_box = None
            bottle_box = None

            for det in detections:
                box = det['box']
                cls = det['class_id']

                # Draw Box
                if cls == 0: # Person
                    # Find largest person (closest to camera)
                    area = (box[2]-box[0]) * (box[3]-box[1])
                    if person_box is None or area > ((person_box[2]-person_box[0])*(person_box[3]-person_box[1])):
                        person_box = box
                    cv2.rectangle(frame, (box[0], box[1]), (box[2], box[3]), (255, 255, 255), 1)

                elif cls in SIP_OBJECTS: # Bottle/Cup
                    bottle_box = box
                    cv2.rectangle(frame, (box[0], box[1]), (box[2], box[3]), (0, 255, 255), 2)
                    cv2.putText(frame, "Drink", (box[0], box[1]-5), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0,255,255), 1)

            # 3. SIP CHECK
            is_sipping = False

            if person_box and bottle_box:
                px1, py1, px2, py2 = person_box

                face_height_ratio = 0.35
                face_bottom = py1 + int((py2 - py1) * face_height_ratio)

                # Draw the Blue "Mouth Zone"
                cv2.rectangle(frame, (px1, py1), (px2, face_bottom), (255, 0, 0), 2)
                cv2.putText(frame, "TARGET ZONE", (px1, py1+15), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (255,0,0), 1)

                # Check Overlap
                bx1, by1, bx2, by2 = bottle_box
                x_left = max(px1, bx1)
                y_top = max(py1, by1)
                x_right = min(px2, bx2)
                y_bottom = min(face_bottom, by2)

                if x_right > x_left and y_bottom > y_top:
                    is_sipping = True

            # 4. Handle Counter
            if is_sipping:
                if not was_sipping:
                    sip_count += 1
                    print(f"SIP DETECTED! (total: {sip_count})", flush=True)

                    # In hydration mode: show green flash, then exit immediately
                    if hydration_mode:
                        cv2.putText(frame, "SIP DETECTED!", (20, 100), cv2.FONT_HERSHEY_SIMPLEX, 1.5, (0, 255, 0), 3)
                        cv2.rectangle(frame, (0,0), (img_w, img_h), (0, 255, 0), 5)
                        cv2.imshow(window_name, frame)
                        cv2.waitKey(1000)
                        cap.release()
                        cv2.destroyAllWindows()
                        return 0  # success

                was_sipping = True

                # VISUAL FEEDBACK: Big Green Text
                cv2.putText(frame, "SIP DETECTED!", (20, 100), cv2.FONT_HERSHEY_SIMPLEX, 1.5, (0, 255, 0), 3)
                cv2.rectangle(frame, (0,0), (img_w, img_h), (0, 255, 0), 5)
            else:
                was_sipping = False

            # Stats / instruction text
            if hydration_mode:
                cv2.putText(frame, "TAKE A SIP TO CONTINUE", (20, 40), cv2.FONT_HERSHEY_SIMPLEX, 1.0, (0, 200, 255), 2)
                elapsed_int = int(elapsed)
                cv2.putText(frame, f"Waiting: {elapsed_int}s", (img_w - 200, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (200, 200, 200), 2)
            else:
                fps = 1.0 / max(time.time() - prev_time, 0.001)
                prev_time = time.time()
                cv2.putText(frame, f"Sips: {sip_count}", (20, 50), cv2.FONT_HERSHEY_SIMPLEX, 1.2, (0, 255, 255), 2)
                cv2.putText(frame, f"FPS: {fps:.1f}", (img_w - 150, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (200, 200, 200), 2)

            cv2.imshow(window_name, frame)

            key = cv2.waitKey(1) & 0xFF

            if hydration_mode:
                # In hydration mode: if the user closes the window, reopen it
                try:
                    if cv2.getWindowProperty(window_name, cv2.WND_PROP_VISIBLE) < 1:
                        cv2.namedWindow(window_name, cv2.WINDOW_NORMAL)
                        cv2.setWindowProperty(window_name, cv2.WND_PROP_TOPMOST, 1)
                        cv2.resizeWindow(window_name, 800, 600)
                except cv2.error:
                    cv2.namedWindow(window_name, cv2.WINDOW_NORMAL)
                    cv2.setWindowProperty(window_name, cv2.WND_PROP_TOPMOST, 1)
                    cv2.resizeWindow(window_name, 800, 600)
            else:
                # In normal mode: 'q' or close window to quit
                if key == ord('q') or cv2.getWindowProperty(window_name, cv2.WND_PROP_VISIBLE) < 1:
                    break

        except Exception as e:
            print(f"Error: {e}", flush=True)
            break

    cap.release()
    cv2.destroyAllWindows()
    return 0


# --- MAIN ---
if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="VitalSync Sip Detector")
    parser.add_argument(
        "--hydration", action="store_true",
        help="Hydration check mode: exit on sip (code 0) or timeout (code 1)"
    )
    parser.add_argument(
        "--timeout", type=int, default=300,
        help="Timeout in seconds for hydration mode (default: 300)"
    )
    args = parser.parse_args()

    session = load_model()
    if session is None:
        sys.exit(1)

    exit_code = run_detection(
        session,
        hydration_mode=args.hydration,
        timeout_seconds=args.timeout,
    )
    sys.exit(exit_code)