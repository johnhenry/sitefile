;; A plugin with three memories: the exported one is small, the other two ask for 64 MiB each. The memory limit is
;; per memory, so a module may have one: this one is refused when it is checked, before it runs.
(module
  (memory (export "memory") 1)
  (memory $b 1024)
  (memory $c 1024)
  (data (i32.const 0) "{\"text\":\"three memories\"}")
  (func (export "sitefile_alloc") (param i32) (result i32) (i32.const 1024))
  (func (export "sitefile_transform") (param i32 i32) (result i64) (i64.const 25)))
