#pragma once

#include <functional>
#include <memory>
#include <string>

#include <nlohmann/json.hpp>
#include <rclcpp/rclcpp.hpp>
#include <std_msgs/msg/string.hpp>

namespace brain::ros2 {
using Json = nlohmann::json;
using Message = std_msgs::msg::String;
inline constexpr char topic[] = "/brain_studio/trace";

// Enqueues an immutable snapshot. Only the executor timer touches DDS.
class TracePublisher {
 public:
  explicit TracePublisher(rclcpp::Node& node, const std::string& name = topic);
  bool try_publish(const Json& record);
  std::size_t dropped() const;

 private:
  struct State;
  std::shared_ptr<State> state_;
  rclcpp::TimerBase::SharedPtr timer_;
};

rclcpp::Subscription<Message>::SharedPtr subscribe(
    rclcpp::Node& node, std::function<void(const Json&)> receive,
    const std::string& name = topic);
}  // namespace brain::ros2
