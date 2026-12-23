"""Decorators for ordinary Python node implementations."""

from inspect import signature

from .graph import _decorate
from ._definitions import STANDARD_MODULE, validate_role


def node(fn=None, *, category="Node", label=None, params=None, role="function"):
    def decorate(func):
        output = signature(func).return_annotation
        validate_role(role, getattr(output, "__name__", output))
        call = _decorate(func, "Node", label, category, params or {})
        call.__brain__.update(role=role, provider="standard" if func.__module__ == STANDARD_MODULE else "project")
        return call
    return decorate if fn is None else decorate(fn)
