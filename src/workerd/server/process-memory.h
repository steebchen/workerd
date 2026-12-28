// Copyright (c) 2026 Ploy
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

#pragma once

#include <kj/common.h>

namespace workerd::server {

// Memory of the process that is not backed by files: heaps, native allocations and stacks.
// Only known on Linux, and only with /proc.
kj::Maybe<size_t> getProcessMemory();

}  // namespace workerd::server
