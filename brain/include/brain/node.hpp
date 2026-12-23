#pragma once

#include <array>
#include <cmath>
#include <cstdint>
#include <limits>
#include <tuple>
#include <type_traits>
#include <utility>

#if defined(_WIN32)
#define BRAIN_DETAIL_EXPORT __declspec(dllexport)
#define BRAIN_DETAIL_CDECL __cdecl
#else
#define BRAIN_DETAIL_EXPORT __attribute__((visibility("default")))
#define BRAIN_DETAIL_CDECL
#endif

namespace brain {

struct Port {
    const char* name;
    const char* type;
    const char* unit;
    std::uint32_t parameter;
    double value;
    double minimum;
    double maximum;
    double step;
};

struct Node {
    const char* name;
    const char* category;
    const char* label;
    const char* result;
    std::uint32_t count;
    const Port* inputs;
    int (BRAIN_DETAIL_CDECL *invoke)(const double*, std::uint32_t, double*);
};

struct Library {
    std::uint32_t version;
    std::uint32_t count;
    const Node* nodes;
};

enum class role { function, pure, condition, scorer, stateful, inference, task, command, debug };

struct Roles {
    std::uint32_t count;
    const char* const* values;
};

constexpr Port input(const char* name) noexcept {
    return {name, nullptr, "", 0, 0, 0, 0, 0};
}

constexpr Port param(const char* name, double value, double minimum, double maximum,
                     double step, const char* unit = "") noexcept {
    return {name, nullptr, unit, 1, value, minimum, maximum, step};
}

namespace detail {

template <typename T>
constexpr bool supported =
    std::is_same_v<T, double> || std::is_same_v<T, float> || std::is_same_v<T, bool> ||
    (std::is_same_v<T, int> && sizeof(int) == 4 && std::numeric_limits<int>::digits == 31);

template <typename T>
constexpr const char* port_type() noexcept {
    static_assert(supported<T>, "Brain nodes use bool, 32-bit int, float, or double by value");
    if constexpr (std::is_same_v<T, bool>) {
        return "bool";
    } else if constexpr (std::is_same_v<T, int>) {
        return "int";
    } else {
        return "float";
    }
}

template <typename T>
bool valid_input(double value) noexcept {
    if (!std::isfinite(value)) {
        return false;
    }
    if constexpr (std::is_same_v<T, bool>) {
        return value == 0 || value == 1;
    } else if constexpr (std::is_same_v<T, int>) {
        return value >= (std::numeric_limits<int>::min)() &&
               value <= (std::numeric_limits<int>::max)() && std::trunc(value) == value;
    } else if constexpr (std::is_same_v<T, float>) {
        constexpr double maximum = (std::numeric_limits<float>::max)();
        return value >= -maximum && value <= maximum;
    } else {
        return true;
    }
}

template <std::size_t Size>
struct NodeSpec {
    Node node;
    std::array<Port, Size> ports;
    const char* role_name;
};

template <role Role>
constexpr const char* role_name() noexcept {
    static_assert(Role >= role::function && Role <= role::debug, "Invalid Brain node role");
    if constexpr (Role == role::function) return "function";
    if constexpr (Role == role::pure) return "pure";
    if constexpr (Role == role::condition) return "condition";
    if constexpr (Role == role::scorer) return "scorer";
    if constexpr (Role == role::stateful) return "stateful";
    if constexpr (Role == role::inference) return "inference";
    if constexpr (Role == role::task) return "task";
    if constexpr (Role == role::command) return "command";
    if constexpr (Role == role::debug) return "debug";
    return nullptr;
}

template <typename Signature>
struct Function {
    static_assert(!std::is_same_v<Signature, Signature>,
                  "Brain nodes must be ordinary, non-variadic functions");
};

template <typename Result, typename... Args>
struct Function<Result (*)(Args...)> {
    template <auto Fn, std::size_t... I>
    static int BRAIN_DETAIL_CDECL invoke(const double* inputs, std::uint32_t count,
                                        double* output, std::index_sequence<I...> = {}) noexcept {
        if (!output || count != sizeof...(Args) || (count && !inputs)) {
            return 1;
        }
        if (!(valid_input<Args>(inputs[I]) && ...)) {
            return 1;
        }
        try {
            const double result = static_cast<double>(Fn(static_cast<Args>(inputs[I])...));
            if (!std::isfinite(result)) {
                return 3;
            }
            *output = result;
            return 0;
        } catch (...) {
            return 2;
        }
    }

    template <auto Fn>
    static int BRAIN_DETAIL_CDECL invoke_node(const double* inputs, std::uint32_t count,
                                             double* output) noexcept {
        return invoke<Fn>(inputs, count, output, std::index_sequence_for<Args...>{});
    }

    template <auto Fn, typename... Ports>
    static constexpr auto make_node(const char* name, const char* category, const char* label,
                                    Ports... descriptors) noexcept {
        if constexpr (sizeof...(Ports) != sizeof...(Args)) {
            static_assert(sizeof...(Ports) == sizeof...(Args),
                          "Brain nodes need one port descriptor per function argument");
        } else {
            std::array<Port, sizeof...(Args)> ports{descriptors...};
            std::size_t index = 0;
            ((ports[index++].type = port_type<Args>()), ...);
            return NodeSpec<sizeof...(Args)>{
                {name, category, label, port_type<Result>(), sizeof...(Args), nullptr, &invoke_node<Fn>},
                ports,
                nullptr,
            };
        }
    }

    template <auto Fn, role Role, typename... Ports>
    static constexpr auto make_role_node(const char* name, const char* category, const char* label,
                                         Ports... ports) noexcept {
        static_assert(Role != role::condition || std::is_same_v<Result, bool>,
                      "A condition node must return bool");
        static_assert(Role != role::scorer || std::is_same_v<Result, int> ||
                      std::is_same_v<Result, float> || std::is_same_v<Result, double>,
                      "A scorer node must return int, float, or double");
        auto spec = make_node<Fn>(name, category, label, ports...);
        spec.role_name = role_name<Role>();
        return spec;
    }
};

template <typename Result, typename... Args>
struct Function<Result (*)(Args...) noexcept> : Function<Result (*)(Args...)> {};

template <auto Fn, typename... Ports>
constexpr auto make_node(const char* name, const char* category, const char* label,
                         Ports... ports) noexcept {
    return Function<decltype(Fn)>::template make_node<Fn>(name, category, label, ports...);
}

template <auto Fn, role Role, typename... Ports>
constexpr auto make_role_node(const char* name, const char* category, const char* label,
                              Ports... ports) noexcept {
    return Function<decltype(Fn)>::template make_role_node<Fn, Role>(name, category, label, ports...);
}

template <std::size_t Size>
constexpr Node bind_ports(const NodeSpec<Size>& spec) noexcept {
    Node node = spec.node;
    if constexpr (Size != 0) {
        node.inputs = spec.ports.data();
    }
    return node;
}

template <typename... Specs>
constexpr auto bind_nodes(const std::tuple<Specs...>& specs) noexcept {
    return std::apply([](const auto&... spec) {
        return std::array<Node, sizeof...(Specs)>{bind_ports(spec)...};
    }, specs);
}

template <typename... Specs>
constexpr auto bind_roles(const std::tuple<Specs...>& specs) noexcept {
    return std::apply([](const auto&... spec) {
        return std::array<const char*, sizeof...(Specs)>{spec.role_name...};
    }, specs);
}

} // namespace detail
} // namespace brain

#define BRAIN_NODE(function, ...) ::brain::detail::make_node<&function>(#function, __VA_ARGS__)
#define BRAIN_NODE_ROLE(function, role, ...) ::brain::detail::make_role_node<&function, role>(#function, __VA_ARGS__)

// Place one registration in a translation unit linked into the node library.
#define BRAIN_NODE_LIBRARY(...)                                                               \
    extern "C" BRAIN_DETAIL_EXPORT const ::brain::Library* BRAIN_DETAIL_CDECL                  \
    brain_nodes_v1() noexcept {                                                               \
        static constexpr auto specs = ::std::make_tuple(__VA_ARGS__);                         \
        static constexpr auto nodes = ::brain::detail::bind_nodes(specs);                      \
        static_assert(nodes.size() != 0, "A Brain node library needs at least one node");       \
        static constexpr ::brain::Library library{1, nodes.size(), nodes.data()};              \
        return &library;                                                                      \
    }                                                                                         \
    extern "C" BRAIN_DETAIL_EXPORT const ::brain::Roles* BRAIN_DETAIL_CDECL                    \
    brain_node_roles_v1() noexcept {                                                          \
        static constexpr auto specs = ::std::make_tuple(__VA_ARGS__);                         \
        static constexpr auto roles = ::brain::detail::bind_roles(specs);                     \
        static constexpr ::brain::Roles result{roles.size(), roles.data()};                    \
        return &result;                                                                       \
    }
