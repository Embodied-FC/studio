// Test peer: Python sends a probe, C++ validates it and returns a tagged copy.
#include "trace.hpp"

#include <cstdlib>
#include <iostream>

int main(int argc, char** argv) {
  const char* local = std::getenv("ROS_LOCALHOST_ONLY");
  if (!local || std::string(local) != "1" || !std::getenv("ROS_DOMAIN_ID")) return 2;
  rclcpp::init(argc, argv);
  auto node = std::make_shared<rclcpp::Node>("brain_trace_peer");
  brain::ros2::TracePublisher publisher(*node);
  auto sub = brain::ros2::subscribe(*node, [&](const brain::ros2::Json& probe) {
    auto reply = probe;
    reply["events"].back()["values"]["via"] = "rclcpp";
    if (publisher.try_publish(reply)) std::cout << probe.dump() << std::endl;
  }, "/brain_studio/trace/probe");
  rclcpp::spin(node);
  rclcpp::shutdown();
}
