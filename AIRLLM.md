# AirLLM on this machine

AirLLM 4.0.0 is checked out under `.vibecoder/airllm/source` and installed
editable into `.vibecoder/airllm/venv`. The environment uses CPU-only PyTorch.
The `airllm` OpenAI-compatible provider is available in `config.json` at
`http://127.0.0.1:11435/v1`.

## Start the local server

From the Vibecoder directory, run:

```powershell
.\.vibecoder\airllm\venv\Scripts\python.exe .\.vibecoder\airllm\server.py
```

The first launch downloads and splits the default `Qwen/Qwen3.8-27B` model.
That is roughly 56 GB of BF16 weights, and AirLLM may need additional disk
space for its split copy. The model files have not been downloaded yet.

The API binds to localhost only. Check it with:

```powershell
Invoke-RestMethod http://127.0.0.1:11435/health
```

To use the provider in Vibecoder, set these fields in
`~/.vibecoder/config.json` (create the file if needed):

```json
{
  "routing": {
    "chatProvider": "airllm",
    "chatModel": "Qwen/Qwen3.8-27B",
    "heavyProvider": "airllm",
    "heavyModel": "Qwen/Qwen3.8-27B",
    "offlineProvider": "airllm",
    "offlineModel": "Qwen/Qwen3.8-27B"
  }
}
```

Keep the AirLLM server running while using Vibecoder. You can lower the server
context to reduce working memory, for example `--context 2048`. Its configured
request timeout is one hour because CPU inference can be slow.

## Hardware limits

The machine has a Ryzen 5 5600GT, 32 GB RAM, and a GeForce GT 730. The installed
PyTorch build reports `cuda=False`, and `nvidia-smi` is unavailable. AirLLM is
therefore configured for CPU inference; its 4 GB GPU examples use newer GPUs
such as an RTX 3090. AirLLM streams weights layer by layer, but this does not
make a 27B model fast on this CPU. Expect much slower responses than a small
quantized GGUF model, especially during Vibecoder's multi-step tool loop.

The target model architecture was checked against the Hugging Face config and
AirLLM maps it to `AirLLMQwen3_5`. Model generation itself has not been run on
this hardware yet.
