using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .main),
    # The runner overrides this address with its own server, which records what the work reports.
    (name = "sink", external = (address = "127.0.0.1:1", http = ())),
  ],
  sockets = [ (name = "http", address = "127.0.0.1:8080", http = (), service = "main") ]
);
const main :Workerd.Worker = (
  modules = [
    (name = "main.js", esModule = embed "main.js"),
    (name = "work.js", esModule = embed "work.js"),
    (name = "tenant.txt", text = embed "work.js"),
  ],
  compatibilityDate = "2025-09-15",
  durableObjectNamespaces = [ (className = "Actor", uniqueKey = "shutdown-test") ],
  durableObjectStorage = (inMemory = void),
  bindings = [
    (name = "loader", workerLoader = ()),
    (name = "sink", service = "sink"),
    (name = "actor", durableObjectNamespace = "Actor"),
  ],
);
