"""Isolated, stdin-only source projection. Never import a workspace module."""

import json
from pathlib import Path
import sys


def main():
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    if sys.version_info < (3, 10):
        raise ValueError("EFC Studio needs Python 3.10+ (set brainStudio.sourcePython)")
    request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    mode = request["mode"]
    if mode == "tree_index":
        from adapters import behaviortree as adapter
        matches = []
        for index, text in enumerate(request["candidates"]):
            try:
                trees = adapter._document(text.encode())[1]
            except ValueError as error:
                if str(error) == "No local BehaviorTree definition":
                    continue
                return {"indexError": {"index": index, "message": str(error)}}
            if request["name"] in trees:
                matches.append(index)
        return {"matches": matches}

    args = [request["text"]]
    kwargs = {}
    if mode == "xml":
        from adapters import behaviortree as adapter
    elif mode == "booster":
        from adapters import booster as adapter
        args.append(request["parameters"])
    elif mode == "python":
        from brain import source as adapter
        if request.get("discover") and "edit" not in request:
            names = adapter.binding_names(args[0])
            if names:
                return {"bindingNames": names}
        if "bindings" in request:
            kwargs["bindings"] = request["bindings"]
        if "project_nodes" in request:
            from brain._definitions import binding_name
            kwargs["project_nodes"] = {module: text for module, text in request["project_nodes"].items()
                                       if binding_name(module)}
        if request.get("binding_stubs"):
            adapter.validate_binding_stubs(request["bindings"], request["binding_stubs"])
    else:
        raise ValueError("Unknown source type")
    if "edit" in request:
        args[-1] = adapter.edit_source(*args, request["edit"], **kwargs)
    project = adapter.inspect_source(*args, **kwargs)
    if request.get("compile"):
        if project["diagnostics"]:
            raise ValueError("; ".join(project["diagnostics"]))
        if not project["graphs"]:
            raise ValueError("没有可校验的蓝图")
        if mode != "python":
            return {"project": project, "compiled": f"已校验 · {len(project['graphs'])} 张图"}
        if not request.get("nativePolicy"):
            compile(args[0], "<studio>", "exec", dont_inherit=True)
            return {"project": project, "compiled": "Python 字节码编译通过"}
    if mode == "python" and request.get("nativePolicy") and not project["diagnostics"]:
        from brain.native import compile_source
        declarations = {**kwargs.get("project_nodes", {}), **kwargs.get("bindings", {}),
                        **request.get("binding_stubs", {})}
        try:
            header = compile_source(args[0], bindings=declarations, native_contract=True)
            if request.get("compile"):
                return {"project": project, "compiled": f"C++ 生成通过 · {len(header.splitlines())} 行"}
        except (ValueError, TypeError, SyntaxError, OverflowError, RecursionError) as error:
            if request.get("compile"):
                raise ValueError(f"原生策略无法编译：{error}") from error
            if "edit" in request:
                raise ValueError(f"原生策略无法编译，未写入：{error}") from error
            project["diagnostics"].append(f"原生策略无法编译：{error}")
    return {"project": project, "changed": args[-1] if "edit" in request else None}


if __name__ == "__main__":
    try:
        print(json.dumps(main(), allow_nan=False))
    except Exception as error:
        print(json.dumps({"error": str(error) or type(error).__name__}))
