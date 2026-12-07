;; A plugin with five tables, one more than a module may have: refused when it is checked.
(module
  (memory (export "memory") 1)
  (table 1 funcref)
  (table 1 funcref)
  (table 1 funcref)
  (table 1 funcref)
  (table 1 funcref)
  (data (i32.const 0) "{\"text\":\"five tables\"}")
  (func (export "sitefile_alloc") (param i32) (result i32) (i32.const 1024))
  (func (export "sitefile_transform") (param i32 i32) (result i64) (i64.const 22)))
