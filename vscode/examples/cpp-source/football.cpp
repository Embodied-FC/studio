#include <brain/node.hpp>

bool can_shoot(double distance, double radius) {
    return distance <= radius;
}

double add_margin(double distance) {
    return distance + 0.2;
}

BRAIN_NODE_LIBRARY(
    BRAIN_NODE(can_shoot, "Decision", "In shooting range",
               brain::input("distance"), brain::param("radius", 0.65, 0.1, 4.0, 0.05, "m")),
    BRAIN_NODE(add_margin, "Decision", "Add safety margin", brain::input("distance"))
)
