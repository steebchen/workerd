// Copyright (c) 2026 Ploy
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

#include "process-memory.h"

#ifdef __linux__
#include <fcntl.h>
#include <unistd.h>

#include <kj/debug.h>
#include <kj/io.h>

#include <cstdio>
#endif

#ifdef WD_USE_TCMALLOC
#include "tcmalloc/malloc_extension.h"
#endif

namespace workerd::server {

kj::Maybe<size_t> getProcessMemory() {
#ifdef __linux__
  // Not every sandbox has /proc. Then the size stays unknown.
  int rawFd = open("/proc/self/statm", O_RDONLY | O_CLOEXEC);
  if (rawFd < 0) return kj::none;
  kj::OwnFd fd(rawFd);
  char buffer[256]{};
  KJ_SYSCALL(read(fd, buffer, sizeof(buffer) - 1));
  // In pages: total size, resident, resident and backed by files.
  unsigned long long total, resident, shared;
  KJ_REQUIRE(sscanf(buffer, "%llu %llu %llu", &total, &resident, &shared) == 3,
      "unexpected content of /proc/self/statm", buffer);
  if (resident < shared) return kj::none;
  return static_cast<size_t>(resident - shared) * static_cast<size_t>(sysconf(_SC_PAGESIZE));
#else
  return kj::none;
#endif
}

#ifdef WD_USE_TCMALLOC

namespace {
size_t getProperty(const char* name) {
  return tcmalloc::MallocExtension::GetNumericProperty(name).value_or(0);
}
}  // namespace

AllocatorMemory getAllocatorMemory() {
  return {
    .free = getProperty("tcmalloc.pageheap_free_bytes") +
        getProperty("tcmalloc.central_cache_free") + getProperty("tcmalloc.transfer_cache_free") +
        getProperty("tcmalloc.sharded_transfer_cache_free") + getProperty("tcmalloc.cpu_free") +
        getProperty("tcmalloc.thread_cache_free"),
    .released = getProperty("tcmalloc.num_released_release_memory_to_system_bytes"),
  };
}

void releaseFreeMemory(size_t bytes) {
  tcmalloc::MallocExtension::ReleaseMemoryToSystem(bytes);
}

#else

AllocatorMemory getAllocatorMemory() {
  return {};
}

void releaseFreeMemory(size_t bytes) {}

#endif

}  // namespace workerd::server
