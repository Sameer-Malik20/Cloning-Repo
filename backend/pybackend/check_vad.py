import onnxruntime as ort
import os

model_path = "silero_vad.onnx"
if os.path.exists(model_path):
    session = ort.InferenceSession(model_path)
    print("Inputs:")
    for input in session.get_inputs():
        print(f" Name: {input.name}, Shape: {input.shape}, Type: {input.type}")
    print("Outputs:")
    for output in session.get_outputs():
        print(f" Name: {output.name}, Shape: {output.shape}, Type: {output.type}")
else:
    print(f"Model {model_path} not found.")
