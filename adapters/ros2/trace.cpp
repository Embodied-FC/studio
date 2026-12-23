#include "trace.hpp"

#include <atomic>
#include <cmath>
#include <deque>
#include <mutex>

namespace brain::ros2 {
namespace {
constexpr std::size_t depth = 16;
constexpr std::size_t max_bytes = 65536;
constexpr std::int64_t max_int = 9007199254740991LL;

bool identifier(const Json& value) {
  if (!value.is_string()) return false;
  const auto& text = value.get_ref<const std::string&>();
  return !text.empty() && text.size() <= 256;
}

bool integral(const Json& value, std::int64_t minimum = 0) {
  if (value.is_number_unsigned()) return value.get<std::uint64_t>() <= max_int;
  if (!value.is_number_integer()) return false;
  auto number = value.get<std::int64_t>();
  return number >= minimum && number <= max_int;
}

bool value_ok(const Json& value, int level = 0) {
  if (level > 8) return false;
  if (value.is_structured()) {
    for (auto it = value.begin(); it != value.end(); ++it) {
      if (value.is_object() && (it.key().empty() || it.key().size() > 256)) return false;
      if (!value_ok(*it, level + 1)) return false;
    }
    return true;
  }
  if (value.is_number_float()) return std::isfinite(value.get<double>());
  return value.is_boolean() || value.is_string() || value.is_null() || integral(value, -max_int);
}

bool valid(const Json& record) {
  if (!record.contains("graph") || !record.contains("player") || !record.contains("tick") ||
      !record.contains("events") || !identifier(record["graph"]) ||
      !(identifier(record["player"]) || integral(record["player"])) ||
      !integral(record["tick"])) return false;
  bool hashed = record.contains("sourceHash");
  if (record.size() != (hashed ? 5 : 4)) return false;
  if (hashed) {
    if (!record["sourceHash"].is_string()) return false;
    const auto& hash = record["sourceHash"].get_ref<const std::string&>();
    if (hash.size() != 64 || hash.find_first_not_of("0123456789abcdef") != std::string::npos)
      return false;
  }
  const auto& events = record["events"];
  if (!events.is_array() || events.empty() || events.size() > 256) return false;
  for (const auto& event : events) {
    if (event.size() != 2 || !event.contains("node") || !identifier(event["node"]) ||
        !event.contains("values") || !event["values"].is_object() ||
        !value_ok(event["values"])) return false;
  }
  return true;
}
}  // namespace

struct TracePublisher::State {
  std::mutex mutex;
  std::deque<Message> pending;
  std::atomic_size_t dropped{0};
  rclcpp::Publisher<Message>::SharedPtr publisher;
};

TracePublisher::TracePublisher(rclcpp::Node& node, const std::string& name)
    : state_(std::make_shared<State>()) {
  state_->publisher = node.create_publisher<Message>(name, rclcpp::QoS(depth).best_effort());
  timer_ = node.create_wall_timer(std::chrono::milliseconds(5), [state = state_] {
    std::deque<Message> batch;
    {
      std::lock_guard<std::mutex> lock(state->mutex);
      batch.swap(state->pending);
    }
    for (const auto& message : batch) state->publisher->publish(message);
  });
}

bool TracePublisher::try_publish(const Json& record) {
  if (valid(record)) {
    try {
      Message message;
      message.data = record.dump();
      if (message.data.size() <= max_bytes) {
        std::unique_lock<std::mutex> lock(state_->mutex, std::try_to_lock);
        if (lock && state_->pending.size() < depth) {
          state_->pending.push_back(std::move(message));
          return true;
        }
      }
    } catch (const Json::exception&) {
      // Invalid UTF-8 in a debug value must not disrupt the strategy.
    }
  }
  ++state_->dropped;
  return false;
}

std::size_t TracePublisher::dropped() const { return state_->dropped.load(); }

rclcpp::Subscription<Message>::SharedPtr subscribe(
    rclcpp::Node& node, std::function<void(const Json&)> receive, const std::string& name) {
  return node.create_subscription<Message>(name, rclcpp::QoS(depth).best_effort(),
      [receive = std::move(receive)](const Message& message) {
        if (message.data.size() > max_bytes) return;
        Json record;
        try {
          record = Json::parse(message.data, [](int level, Json::parse_event_t, Json&) {
            if (level > 16) throw std::length_error("trace nested too deeply");
            return true;
          });
        } catch (const Json::exception&) {
          return;
        } catch (const std::length_error&) {
          return;
        }
        if (valid(record)) receive(record);
      });
}
}  // namespace brain::ros2
