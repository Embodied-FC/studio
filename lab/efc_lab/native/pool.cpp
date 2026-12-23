#include <mujoco/mujoco.h>

#include <condition_variable>
#include <cstddef>
#include <mutex>
#include <thread>
#include <vector>

namespace {
using Step = decltype(&mj_step);

class Pool {
 public:
  Pool(Step step, const mjModel* model, mjData* const* data, std::size_t count,
       std::size_t workers)
      : step_(step), model_(model), data_(data, data + count), workers_(workers) {
    threads_.reserve(workers_ - 1);
    try {
      for (std::size_t i = 1; i < workers_; ++i) {
        threads_.emplace_back([this, i] { work(i); });
      }
    } catch (...) {
      stop();
      throw;
    }
  }

  ~Pool() { stop(); }

  // The Python wrapper serializes advance and destruction for a given pool.
  void advance(int substeps) {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      substeps_ = substeps;
      pending_ = threads_.size();
      ++generation_;
    }
    job_.notify_all();
    partition(0, substeps);

    std::unique_lock<std::mutex> lock(mutex_);
    done_.wait(lock, [this] { return pending_ == 0; });
  }

 private:
  void partition(std::size_t worker, int substeps) {
    for (std::size_t i = worker; i < data_.size(); i += workers_) {
      for (int step = 0; step < substeps; ++step) {
        step_(model_, data_[i]);
      }
    }
  }

  void work(std::size_t worker) {
    std::size_t seen = 0;
    std::unique_lock<std::mutex> lock(mutex_);
    while (true) {
      job_.wait(lock, [this, seen] { return stopping_ || generation_ != seen; });
      if (stopping_) return;
      seen = generation_;
      const int substeps = substeps_;
      lock.unlock();
      partition(worker, substeps);
      lock.lock();
      if (--pending_ == 0) done_.notify_one();
    }
  }

  void stop() {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      stopping_ = true;
    }
    job_.notify_all();
    for (auto& thread : threads_) thread.join();
  }

  const Step step_;
  const mjModel* const model_;
  const std::vector<mjData*> data_;
  const std::size_t workers_;
  std::mutex mutex_;
  std::condition_variable job_;
  std::condition_variable done_;
  std::vector<std::thread> threads_;
  std::size_t generation_ = 0;
  std::size_t pending_ = 0;
  int substeps_ = 0;
  bool stopping_ = false;
};
}  // namespace

extern "C" {
void* efc_pool_create(Step step, const mjModel* model, mjData* const* data,
                      std::size_t count, std::size_t workers) {
  if (!step || !model || !data || workers < 2 || workers > count) return nullptr;
  try {
    return new Pool(step, model, data, count, workers);
  } catch (...) {
    return nullptr;
  }
}

void efc_pool_step(void* pool, int substeps) {
  static_cast<Pool*>(pool)->advance(substeps);
}

void efc_pool_destroy(void* pool) { delete static_cast<Pool*>(pool); }
}
