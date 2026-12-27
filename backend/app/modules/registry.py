from typing import Callable, Dict

MODULE_EXECUTORS: Dict[str, Callable] = {}

def register_module(name: str):
    def deco(fn: Callable):
        MODULE_EXECUTORS[name] = fn
        return fn
    return deco
