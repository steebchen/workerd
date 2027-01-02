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

}  // namespace workerd::server
