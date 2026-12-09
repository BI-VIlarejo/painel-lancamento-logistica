# Modelos ONNX locais (somente leitura na imagem Docker)

- `face_detection_yunet_2023mar.onnx` (227 KB): OpenCV Zoo YuNet (Licença MIT) — detecção facial + 5 landmarks para alinhamento.
- `ghostfacenet_fp32.onnx` (15.5 MB): GhostFaceNet FP32 512D via `andestech/ModelZoo` (Licença Apache 2.0) / `HamadYA/GhostFaceNets` (Licença MIT) — extração de embedding facial 512D (`input_1:0` `[1, 112, 112, 3]` RGB normalizado `(x - 127.5) / 128.0`, saída `Identity:0` `[1, 512]` L2-normalizada no extrator).
