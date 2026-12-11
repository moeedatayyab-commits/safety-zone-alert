import cv2

# 0, 1, 2, 3 number ek-ek karke try karte hain
for i in range(4):
    cap = cv2.VideoCapture(i, cv2.CAP_DSHOW)
    ok, frame = cap.read()
    print("Camera", i, "->", "CHAL RAHA HAI" if ok else "nahi mila")
    cap.release()