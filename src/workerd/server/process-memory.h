// Copyright (c) 2026 Ploy
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

#pragma once

#include <kj/common.h>

namespace workerd::server {

// Memory of the process that is not backed by files: heaps, native allocations and stacks.
// Only known on Linux, and only with /proc.
kj::Maybe<size_t> getProcessMemory();

// What the native allocator knows about its own memory. All zero in builds without tcmalloc.
struct AllocatorMemory {
  // Freed by the program and kept for later allocations.
  size_t free = 0;
  // Handed back by releaseFreeMemory() since the process started.
  size_t released = 0;
};
AllocatorMemory getAllocatorMemory();

// Hands up to `bytes` of freed memory back to the operating system. The allocator keeps what it
// needed within the last 5 minutes. Blocks the calling thread for the system calls.
void releaseFreeMemory(size_t bytes);

}  // namespace workerd::server
