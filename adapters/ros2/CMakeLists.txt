cmake_minimum_required(VERSION 3.16)
project(brain_ros2_trace LANGUAGES C CXX)

find_package(ament_cmake REQUIRED)
find_package(rclcpp REQUIRED)
find_package(std_msgs REQUIRED)
find_path(BRAIN_JSON_INCLUDE nlohmann/json.hpp
  HINTS "${CMAKE_CURRENT_SOURCE_DIR}/../../build/_deps/nlohmann_json-src/include")
if(NOT BRAIN_JSON_INCLUDE)
  message(FATAL_ERROR "Install nlohmann-json3-dev or set BRAIN_JSON_INCLUDE")
endif()

add_library(brain_ros2_trace STATIC trace.cpp)
target_compile_features(brain_ros2_trace PUBLIC cxx_std_17)
target_include_directories(brain_ros2_trace PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}" "${BRAIN_JSON_INCLUDE}")
ament_target_dependencies(brain_ros2_trace rclcpp std_msgs)
if(APPLE)
  # RoboStack exports Python message extensions transitively through rclcpp.
  # Loading those unreferenced dylibs from a C++ executable needs a Python host.
  target_link_options(brain_ros2_trace INTERFACE "LINKER:-dead_strip_dylibs")
endif()

option(BRAIN_ROS2_TEST_PEER "Build the loopback-only interoperability probe" OFF)
if(BRAIN_ROS2_TEST_PEER)
  add_executable(brain_trace_peer peer.cpp)
  target_link_libraries(brain_trace_peer PRIVATE brain_ros2_trace)
endif()
