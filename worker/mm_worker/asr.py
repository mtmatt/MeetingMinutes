"""Speech recognition with Qwen3-ASR."""

from __future__ import annotations

import logging
import os
from typing import Callable, List, Optional, Sequence, Tuple

import numpy as np

log = logging.getLogger("mm_worker.asr")


def native_bf16(torch, device) -> bool:
    """Whether the GPU computes in bfloat16 itself (Ampere, compute capability 8, or later).

    Not torch.cuda.is_bf16_supported(): recent versions answer yes on a T4 too, which only
    emulates it. The model then runs about three times slower there than in float16.
    """
    try:
        major, _ = torch.cuda.get_device_capability(device)
    except Exception:
        return bool(torch.cuda.is_bf16_supported())
    return major >= 8


class Transcriber:
    def __init__(self, model: str, device: str, backend: str = "transformers", batch_size: int = 16, max_new_tokens: int = 512):
        self.model_name = model
        self.device = device
        self.backend = backend
        self.batch_size = max(1, batch_size)
        self.max_new_tokens = max_new_tokens
        self._model = None

    def load(self):
        if self._model is not None:
            return self._model
        import torch
        from qwen_asr import Qwen3ASRModel

        if self.backend == "vllm":
            self._model = Qwen3ASRModel.LLM(
                model=self.model_name,
                gpu_memory_utilization=0.6,
                max_inference_batch_size=self.batch_size * 4,
                max_new_tokens=self.max_new_tokens,
            )
        else:
            # bfloat16 on NVIDIA and Apple silicon (M2 and later); ASR_DTYPE=float16 or
            # float32 if a GPU or its driver lacks it. GPUs older than Ampere (a T4,
            # a V100) have no bfloat16, so they get float16 unless told otherwise.
            chosen = os.environ.get("ASR_DTYPE", "").strip()
            if not chosen:
                chosen = "bfloat16"
                if str(self.device).startswith("cuda") and torch.cuda.is_available() and not native_bf16(torch, self.device):
                    chosen = "float16"
                    log.info("this GPU has no bfloat16: loading the ASR model in float16")
            dtype = getattr(torch, chosen)
            self._model = Qwen3ASRModel.from_pretrained(
                self.model_name,
                dtype=dtype,
                device_map=self.device,
                max_inference_batch_size=self.batch_size,
                max_new_tokens=self.max_new_tokens,
            )
        return self._model

    def transcribe(
        self,
        clips: Sequence[np.ndarray],
        sr: int,
        context: str = "",
        language: Optional[str] = None,
        progress: Optional[Callable[[float], bool]] = None,
    ) -> List[Tuple[str, str]]:
        """Transcribe clips in batches. Returns (language, text) per clip.

        ``progress`` receives the completed fraction after each batch and may
        return False to abort.
        """
        model = self.load()
        results: List[Tuple[str, str]] = []
        step = self.batch_size if self.backend != "vllm" else self.batch_size * 4
        for i in range(0, len(clips), step):
            batch = [(np.ascontiguousarray(c, dtype=np.float32), sr) for c in clips[i : i + step]]
            out = model.transcribe(audio=batch, context=context, language=language)
            results.extend((r.language or "", r.text or "") for r in out)
            if progress is not None and progress(min(1.0, (i + len(batch)) / max(1, len(clips)))) is False:
                raise InterruptedError("canceled")
        return results
