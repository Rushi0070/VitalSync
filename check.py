import onnxruntime as ort

# Load on CPU just to check the settings
session = ort.InferenceSession("model.onnx", providers=['CPUExecutionProvider'])

# GET INPUT INFO
input_info = session.get_inputs()[0]
input_name = input_info.name
input_shape = input_info.shape

# GET OUTPUT INFO
output_info = session.get_outputs()[0]
output_name = output_info.name

print(f"------------ MODEL INFO ------------")
print(f"1. Input Name: '{input_name}'")
print(f"2. Input Shape: {input_shape}")
print(f"3. Output Name: '{output_name}'")
print(f"------------------------------------")