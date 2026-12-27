using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "main", worker = .main), (name = "tail", worker = .tail) ],
  sockets = [ (name = "http", address = "127.0.0.1:8081", http = (), service = "main") ]
);
const main :Workerd.Worker = (
  modules = [ (name = "memory.js", esModule = embed "memory.js") ],
  compatibilityDate = "2025-09-15",
  bindings = [
    # 128 MiB budget, 256 MiB limit.
    (name = "loader", workerLoader = (
      maxCachedMemoryBytes = 1073741824,
      workerMemoryBudgetBytes = 134217728,
      workerMemoryLimitBytes = 268435456,
    )),
    (name = "noBudgetLoader", workerLoader = (workerMemoryLimitBytes = 268435456)),
    (name = "tail", service = "tail"),
  ]
);
const tail :Workerd.Worker = (
  modules = [ (name = "tail.js", esModule = embed "memory-tail.js") ],
  compatibilityDate = "2025-09-15"
);
