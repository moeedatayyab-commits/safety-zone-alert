from ultralytics import YOLO
import cv2

model = YOLO("yolov8n.pt")        # pretrained model (pehli baar khud download hoga)
cap = cv2.VideoCapture(0)         # 0 = laptop webcam

while True:
    ok, frame = cap.read()
    if not ok:
        break
    # classes=[0] ka matlab sirf "person", conf=0.5 ka matlab 50% se zyada yaqeen
    result = model(frame, classes=[0], conf=0.5, verbose=False)[0]
    for box in result.boxes.xyxy.tolist():
        x1, y1, x2, y2 = map(int, box)
        cv2.rectangle(frame, (x1, y1), (x2, y2), (0, 255, 0), 2)
    cv2.imshow("YOLO test", frame)
    if cv2.waitKey(1) & 0xFF == ord("q"):   # q dabao to band
        break

cap.release()
cv2.destroyAllWindows()