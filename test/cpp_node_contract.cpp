#include <brain/node.hpp>

#include <cassert>
#include <cstring>
#include <limits>
#include <type_traits>

namespace {

double combine(float value, int count, bool enabled) {
    return enabled ? static_cast<double>(value) + count : 0;
}

float echo_float(float value) {
    if (value == -42) {
        throw value;
    }
    return value;
}

bool ready() noexcept {
    return true;
}

double nonfinite() {
    return std::numeric_limits<double>::quiet_NaN();
}

} // namespace

BRAIN_NODE_LIBRARY(
    BRAIN_NODE(combine, "Test", "Combine", brain::input("value"), brain::input("count"),
               brain::param("enabled", 1, 0, 1, 1)),
    BRAIN_NODE(echo_float, "Test", "Echo", brain::param("value", -1.5, -2, 2, 0.25, "m")),
    BRAIN_NODE(ready, "Test", "Ready"),
    BRAIN_NODE(nonfinite, "Test", "Nonfinite")
)

int main() {
    static_assert(std::is_standard_layout_v<brain::Library> && std::is_trivial_v<brain::Library>);
    static_assert(std::is_standard_layout_v<brain::Node> && std::is_trivial_v<brain::Node>);
    static_assert(std::is_standard_layout_v<brain::Port> && std::is_trivial_v<brain::Port>);
    static_assert(noexcept(brain_nodes_v1()));
    const brain::Library* library = brain_nodes_v1();
    assert(library == brain_nodes_v1());
    assert(library->version == 1 && library->count == 4);
    const auto& combine_node = library->nodes[0];
    const auto& echo = library->nodes[1];
    assert(std::strcmp(combine_node.name, "combine") == 0);
    assert(std::strcmp(combine_node.category, "Test") == 0);
    assert(std::strcmp(combine_node.label, "Combine") == 0);
    assert(std::strcmp(combine_node.result, "float") == 0);
    assert(combine_node.count == 3 && echo.count == 1);
    assert(std::strcmp(combine_node.inputs[0].type, "float") == 0);
    assert(std::strcmp(combine_node.inputs[1].type, "int") == 0);
    assert(std::strcmp(combine_node.inputs[2].type, "bool") == 0);
    assert(combine_node.inputs[0].parameter == 0 && combine_node.inputs[2].parameter == 1);
    assert(std::strcmp(echo.inputs[0].name, "value") == 0);
    assert(std::strcmp(echo.inputs[0].unit, "m") == 0);
    assert(echo.inputs[0].value == -1.5 && echo.inputs[0].minimum == -2);
    assert(echo.inputs[0].maximum == 2 && echo.inputs[0].step == 0.25);

    double output = -1;
    double args[]{1.25, 3, 1};
    assert(combine_node.invoke(args, 3, &output) == 0 && output == 4.25);
    args[2] = 0;
    assert(combine_node.invoke(args, 3, &output) == 0 && output == 0);
    args[2] = 2;
    assert(combine_node.invoke(args, 3, &output) == 1 && output == 0);
    args[2] = 1;
    args[1] = 3.5;
    assert(combine_node.invoke(args, 3, &output) == 1 && output == 0);
    args[1] = static_cast<double>((std::numeric_limits<int>::max)());
    assert(combine_node.invoke(args, 3, &output) == 0 && output == args[1] + 1.25);
    args[1] += 1;
    assert(combine_node.invoke(args, 3, &output) == 1);
    args[1] = static_cast<double>((std::numeric_limits<int>::min)());
    assert(combine_node.invoke(args, 3, &output) == 0 && output == args[1] + 1.25);
    args[1] -= 1;
    assert(combine_node.invoke(args, 3, &output) == 1);
    assert(combine_node.invoke(args, 2, &output) == 1);
    assert(combine_node.invoke(nullptr, 3, &output) == 1);
    assert(combine_node.invoke(args, 3, nullptr) == 1);

    double value = (std::numeric_limits<float>::max)();
    assert(echo.invoke(&value, 1, &output) == 0 && output == value);
    value *= 2;
    assert(echo.invoke(&value, 1, &output) == 1);
    value = std::numeric_limits<double>::infinity();
    assert(echo.invoke(&value, 1, &output) == 1);
    value = std::numeric_limits<double>::quiet_NaN();
    assert(echo.invoke(&value, 1, &output) == 1);
    value = -42;
    assert(echo.invoke(&value, 1, &output) == 2);
    assert(output == (std::numeric_limits<float>::max)());

    const auto& zero = library->nodes[2];
    assert(zero.count == 0 && !zero.inputs);
    assert(std::strcmp(zero.result, "bool") == 0);
    assert(zero.invoke(nullptr, 0, &output) == 0 && output == 1);
    assert(library->nodes[3].invoke(nullptr, 0, &output) == 3 && output == 1);
}
