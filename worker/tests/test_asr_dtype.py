from types import SimpleNamespace

from mm_worker.asr import native_bf16


def fake_torch(capability, emulated=True):
    def get_device_capability(device):
        if capability is None:
            raise RuntimeError("no device")
        return capability

    return SimpleNamespace(cuda=SimpleNamespace(get_device_capability=get_device_capability, is_bf16_supported=lambda: emulated))


def test_a_t4_has_no_bfloat16_of_its_own_even_when_torch_says_it_does():
    # Recent torch answers is_bf16_supported() == True on a T4 (7.5), which only emulates it.
    assert native_bf16(fake_torch((7, 5)), "cuda") is False
    assert native_bf16(fake_torch((7, 0)), "cuda") is False


def test_ampere_and_later_compute_in_bfloat16():
    assert native_bf16(fake_torch((8, 9)), "cuda") is True  # L4
    assert native_bf16(fake_torch((8, 0)), "cuda") is True  # A100
    assert native_bf16(fake_torch((9, 0)), "cuda") is True


def test_without_a_capability_it_asks_torch():
    assert native_bf16(fake_torch(None, emulated=False), "cuda") is False
    assert native_bf16(fake_torch(None, emulated=True), "cuda") is True
