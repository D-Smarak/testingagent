ui = true
disable_mlock = true
api_addr = "http://openbao:8200"
cluster_addr = "https://openbao:8201"
listener "tcp" {
 address = "0.0.0.0:8200"
 tls_disable = 1
}
storage "raft" {
 path = "/openbao/data"
 node_id = "testingagent-local"
}
