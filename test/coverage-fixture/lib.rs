// Small Rust fixture exercising the call-resolution cases tree-sitter handles
// well vs poorly. Hand-curated so we know the ground-truth.

pub struct Engine;

impl Engine {
    /// Caller fn — has six outgoing calls of different kinds.
    pub fn run(&self) -> i32 {
        // (1) path-qualified inherent call: should resolve via Engine::compute fullPath.
        let x = Engine::compute(self, 1);
        // (2) path-qualified free fn: resolves via util::add.
        let y = crate::util::add(2, 3);
        // (3) method call on self: AMBIGUOUS — only the name `step` is visible to
        // tree-sitter. Multiple definitions named `step` exist below.
        let z = self.step(x);
        // (4) macro_invocation: rust-only, tree-sitter detects it.
        println!("{} {} {}", x, y, z);
        // (5) trait method via generic constraint: AMBIGUOUS — there are two impls.
        let w = describe(&self);
        // (6) call into an external function that doesn't exist in workspace: unresolved.
        external_unknown();
        x + y + z + w
    }

    pub fn compute(&self, n: i32) -> i32 {
        let mid = self.step(n);
        mid * 2
    }

    pub fn step(&self, n: i32) -> i32 {
        n + 1
    }
}

pub mod util {
    pub fn add(a: i32, b: i32) -> i32 {
        a + b
    }
    /// Another fn named `step` in a different module — pollutes the workspace
    /// index. tree-sitter cannot tell `self.step` from this one.
    pub fn step(n: i32) -> i32 {
        n * 10
    }
}

pub trait Describe {
    fn describe(&self) -> i32;
}

impl Describe for Engine {
    fn describe(&self) -> i32 { 1 }
}

pub struct Other;
impl Describe for Other {
    fn describe(&self) -> i32 { 2 }
}

pub fn describe<T: Describe>(t: &T) -> i32 {
    t.describe()
}

fn external_unknown() {
    // Empty — but pretend this is in a third-party crate the user can't see.
}
