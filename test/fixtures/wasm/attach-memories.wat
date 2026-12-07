;; An attachment with three memories: the exported one is small, the other two ask for 64 MiB each (together far
;; over the 64 MiB a call may use). A module may have one memory, so this one is refused before a server starts.
(module
  (memory (export "memory") 1)
  (memory $b 1024)
  (memory $c 1024)
  (data (i32.const 0) "{\"pass\":true}")
  (func (export "sitefile_alloc") (param i32) (result i32) (i32.const 1024))
  (func (export "sitefile_attach") (param i32 i32) (result i64) (i64.const 13)))
