using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "main", worker = .main) ],
  sockets = [ (name = "http", address = "127.0.0.1:8083", http = (), service = "main") ]
);
const main :Workerd.Worker = (
  modules = [ (name = "drop.js", esModule = embed "drop.js") ],
  compatibilityDate = "2025-09-15",
  # No budget: nothing but drop() removes a tenant.
  bindings = [ (name = "loader", workerLoader = ()) ]
);
