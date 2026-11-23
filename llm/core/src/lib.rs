//! Neuron LLM core: integer-only transformer inference that runs the same, bit for bit,
//! on a host and inside a Solana program.
//!
//! - [`layout`]: the on-chain model blob and session formats.
//! - [`fixed`]: Q16 fixed-point math (norms, softmax, SiLU, quantization).
//! - [`matmul`]: int8 matmul kernels (reference, packed for SBF bytecode).
//! - [`forward`]: the forward pass, one layer (or the classifier) per call.
//! - [`judge`]: the spend judge's prompt format and verdicts.
#![no_std]

// Models in many parts are tracked on the heap (the program brings an allocator).
extern crate alloc;
#[cfg(any(feature = "host", test))]
extern crate std;

pub mod fixed;
pub mod forward;
pub mod judge;
pub mod layout;
pub mod matmul;

#[cfg(feature = "host")]
pub mod host;
