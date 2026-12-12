/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/neuron_settlement.json`.
 */
export type NeuronSettlement = {
  "address": "GkewMsEjtawJfjikMb3EajZFgfSQdZpLXBxxVKTv3yqu",
  "metadata": {
    "name": "neuronSettlement",
    "version": "0.1.0",
    "spec": "0.1.0",
    "description": "Neuron Network: records Neuron rollup checkpoints (slot, blockhash, state root) on Solana"
  },
  "instructions": [
    {
      "name": "acceptAdmin",
      "discriminator": [
        112,
        42,
        45,
        90,
        116,
        181,
        13,
        170
      ],
      "accounts": [
        {
          "name": "newAdmin",
          "signer": true
        },
        {
          "name": "rollup",
          "writable": true
        }
      ],
      "args": []
    },
    {
      "name": "initialize",
      "discriminator": [
        175,
        175,
        109,
        31,
        13,
        152,
        155,
        237
      ],
      "accounts": [
        {
          "name": "admin",
          "writable": true,
          "signer": true
        },
        {
          "name": "rollup",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  111,
                  108,
                  108,
                  117,
                  112
                ]
              },
              {
                "kind": "arg",
                "path": "chainId"
              }
            ]
          }
        },
        {
          "name": "program",
          "address": "GkewMsEjtawJfjikMb3EajZFgfSQdZpLXBxxVKTv3yqu"
        },
        {
          "name": "programData"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "chainId",
          "type": "u64"
        },
        {
          "name": "sequencer",
          "type": "pubkey"
        },
        {
          "name": "genesisBlockhash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "genesisStateRoot",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "invalidateCheckpoint",
      "discriminator": [
        177,
        91,
        17,
        146,
        225,
        195,
        91,
        22
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "rollup"
          ]
        },
        {
          "name": "rollup",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "slot",
          "type": "u64"
        }
      ]
    },
    {
      "name": "postCheckpoint",
      "discriminator": [
        185,
        167,
        107,
        161,
        228,
        175,
        244,
        98
      ],
      "accounts": [
        {
          "name": "sequencer",
          "signer": true,
          "relations": [
            "rollup"
          ]
        },
        {
          "name": "rollup",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "slot",
          "type": "u64"
        },
        {
          "name": "blockhash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "stateRoot",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "prevBlockhash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "proposeAdmin",
      "discriminator": [
        121,
        214,
        199,
        212,
        87,
        39,
        117,
        234
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "rollup"
          ]
        },
        {
          "name": "rollup",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "newAdmin",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "rewind",
      "docs": [
        "Recovery from a bad checkpoint: requires `set_paused(true)` first."
      ],
      "discriminator": [
        228,
        47,
        187,
        162,
        12,
        58,
        151,
        221
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "rollup"
          ]
        },
        {
          "name": "rollup",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "toSlot",
          "type": "u64"
        }
      ]
    },
    {
      "name": "rewindTo",
      "docs": [
        "The same, to a checkpoint that has left the recent list: the admin gives it in full."
      ],
      "discriminator": [
        245,
        65,
        54,
        41,
        251,
        22,
        160,
        64
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "rollup"
          ]
        },
        {
          "name": "rollup",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "slot",
          "type": "u64"
        },
        {
          "name": "blockhash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "stateRoot",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "setChallengePeriod",
      "discriminator": [
        143,
        103,
        187,
        18,
        71,
        186,
        202,
        101
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "rollup"
          ]
        },
        {
          "name": "rollup",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "seconds",
          "type": "i64"
        }
      ]
    },
    {
      "name": "setPaused",
      "discriminator": [
        91,
        60,
        125,
        192,
        176,
        225,
        166,
        218
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "rollup"
          ]
        },
        {
          "name": "rollup",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "paused",
          "type": "bool"
        }
      ]
    },
    {
      "name": "setSequencer",
      "discriminator": [
        69,
        210,
        93,
        9,
        44,
        230,
        78,
        22
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "rollup"
          ]
        },
        {
          "name": "rollup",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "sequencer",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "verifyStateRoot",
      "discriminator": [
        161,
        100,
        229,
        90,
        13,
        222,
        161,
        94
      ],
      "accounts": [
        {
          "name": "rollup"
        }
      ],
      "args": [
        {
          "name": "slot",
          "type": "u64"
        },
        {
          "name": "stateRoot",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    }
  ],
  "accounts": [
    {
      "name": "rollupState",
      "discriminator": [
        100,
        219,
        127,
        149,
        135,
        153,
        137,
        174
      ]
    }
  ],
  "events": [
    {
      "name": "adminChanged",
      "discriminator": [
        232,
        34,
        31,
        226,
        62,
        18,
        19,
        114
      ]
    },
    {
      "name": "adminProposed",
      "discriminator": [
        129,
        249,
        226,
        227,
        199,
        82,
        110,
        243
      ]
    },
    {
      "name": "challengePeriodChanged",
      "discriminator": [
        231,
        65,
        8,
        132,
        241,
        125,
        18,
        69
      ]
    },
    {
      "name": "checkpointInvalidated",
      "discriminator": [
        160,
        12,
        78,
        174,
        36,
        37,
        76,
        116
      ]
    },
    {
      "name": "checkpointPosted",
      "discriminator": [
        250,
        122,
        64,
        118,
        110,
        97,
        9,
        55
      ]
    },
    {
      "name": "pauseChanged",
      "discriminator": [
        238,
        188,
        213,
        78,
        134,
        209,
        178,
        218
      ]
    },
    {
      "name": "rewound",
      "discriminator": [
        232,
        66,
        170,
        119,
        133,
        247,
        113,
        234
      ]
    },
    {
      "name": "rollupInitialized",
      "discriminator": [
        240,
        28,
        87,
        188,
        2,
        60,
        4,
        124
      ]
    },
    {
      "name": "sequencerChanged",
      "discriminator": [
        173,
        121,
        132,
        83,
        102,
        240,
        50,
        229
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "paused",
      "msg": "Checkpoints are paused by the admin"
    },
    {
      "code": 6001,
      "name": "slotNotIncreasing",
      "msg": "Checkpoint slot must be greater than the latest checkpoint's slot"
    },
    {
      "code": 6002,
      "name": "wrongParent",
      "msg": "prev_blockhash does not match the latest checkpoint's blockhash"
    },
    {
      "code": 6003,
      "name": "unknownCheckpoint",
      "msg": "No valid recent checkpoint has that slot and state root"
    },
    {
      "code": 6004,
      "name": "slotGapTooLarge",
      "msg": "Checkpoint slot is too far ahead of the latest checkpoint"
    },
    {
      "code": 6005,
      "name": "challengeWindowOpen",
      "msg": "That checkpoint is still inside its challenge window"
    },
    {
      "code": 6006,
      "name": "notUpgradeAuthority",
      "msg": "Only the program's upgrade authority can initialize a rollup"
    },
    {
      "code": 6007,
      "name": "notPendingAdmin",
      "msg": "Signer is not the proposed admin"
    },
    {
      "code": 6008,
      "name": "invalidChallengePeriod",
      "msg": "Challenge period must be zero or positive"
    },
    {
      "code": 6009,
      "name": "mustBePaused",
      "msg": "Rewinding requires checkpoints to be paused first"
    },
    {
      "code": 6010,
      "name": "latestInvalidated",
      "msg": "The latest checkpoint was invalidated: rewind before posting on top of it"
    },
    {
      "code": 6011,
      "name": "invalidatedCheckpoint",
      "msg": "That checkpoint was invalidated: rewind to the one before it and post it again"
    }
  ],
  "types": [
    {
      "name": "adminChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "rollup",
            "type": "pubkey"
          },
          {
            "name": "oldAdmin",
            "type": "pubkey"
          },
          {
            "name": "newAdmin",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "adminProposed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "rollup",
            "type": "pubkey"
          },
          {
            "name": "proposedAdmin",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "challengePeriodChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "rollup",
            "type": "pubkey"
          },
          {
            "name": "challengePeriod",
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "checkpoint",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "slot",
            "type": "u64"
          },
          {
            "name": "blockhash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "stateRoot",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "postedAt",
            "type": "i64"
          },
          {
            "name": "invalidated",
            "docs": [
              "Set by the admin (invalidate or rewind): no longer verifiable."
            ],
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "checkpointInvalidated",
      "docs": [
        "A recent checkpoint was marked unusable (e.g. a bad state root), and with it every",
        "recent checkpoint after that slot."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "rollup",
            "type": "pubkey"
          },
          {
            "name": "slot",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "checkpointPosted",
      "docs": [
        "One per checkpoint. Replaying these from genesis must reproduce `RollupState::chain`."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "rollup",
            "type": "pubkey"
          },
          {
            "name": "index",
            "type": "u64"
          },
          {
            "name": "slot",
            "type": "u64"
          },
          {
            "name": "blockhash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "stateRoot",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "prevBlockhash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "chain",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "postedAt",
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "pauseChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "rollup",
            "type": "pubkey"
          },
          {
            "name": "paused",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "rewound",
      "docs": [
        "Settlement was rewound to a known-good checkpoint (`rewind` or `rewind_to`), and the",
        "checkpoints that don't lead to it were invalidated. Replays fold this in with",
        "`rewind_chain`."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "rollup",
            "type": "pubkey"
          },
          {
            "name": "toSlot",
            "type": "u64"
          },
          {
            "name": "blockhash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "stateRoot",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "chain",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "rollupInitialized",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "rollup",
            "type": "pubkey"
          },
          {
            "name": "chainId",
            "type": "u64"
          },
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "sequencer",
            "type": "pubkey"
          },
          {
            "name": "genesisBlockhash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "genesisStateRoot",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "rollupState",
      "docs": [
        "One per rollup. FIELD ORDER IS AN INTERFACE: the sequencer node reads raw byte",
        "offsets (admin 8..40, sequencer 40..72, chain_id 72..80, genesis_blockhash 80..112,",
        "latest_slot 112..120, latest_blockhash 120..152, latest_state_root 152..184,",
        "checkpoint_count 184..192, chain 192..224, last_posted_at 224..232, paused 232).",
        "Only ever append new fields after `bump`."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "sequencer",
            "docs": [
              "The only key allowed to post checkpoints."
            ],
            "type": "pubkey"
          },
          {
            "name": "chainId",
            "type": "u64"
          },
          {
            "name": "genesisBlockhash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "latestSlot",
            "type": "u64"
          },
          {
            "name": "latestBlockhash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "latestStateRoot",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "checkpointCount",
            "type": "u64"
          },
          {
            "name": "chain",
            "docs": [
              "Hash chain over every checkpoint (and rewind) ever recorded."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "lastPostedAt",
            "type": "i64"
          },
          {
            "name": "paused",
            "type": "bool"
          },
          {
            "name": "recent",
            "docs": [
              "Ring buffer, slot = checkpoint index % RECENT_CHECKPOINTS. Literal length so",
              "the IDL can describe it; the assertion below keeps it in sync."
            ],
            "type": {
              "array": [
                {
                  "defined": {
                    "name": "checkpoint"
                  }
                },
                8
              ]
            }
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "challengePeriod",
            "docs": [
              "Seconds a checkpoint must age before `verify_state_root` accepts it."
            ],
            "type": "i64"
          },
          {
            "name": "pendingAdmin",
            "docs": [
              "Proposed new admin (two-step handover); default = none."
            ],
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "sequencerChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "rollup",
            "type": "pubkey"
          },
          {
            "name": "oldSequencer",
            "type": "pubkey"
          },
          {
            "name": "newSequencer",
            "type": "pubkey"
          }
        ]
      }
    }
  ],
  "constants": [
    {
      "name": "maxSlotGap",
      "docs": [
        "A checkpoint may be at most this many slots past the latest one (~4.6 days of",
        "400 ms blocks), so one bogus `slot = u64::MAX` can't brick settlement."
      ],
      "type": "u64",
      "value": "1000000"
    },
    {
      "name": "rollupSeed",
      "docs": [
        "PDA seed for a rollup's settlement state: [ROLLUP_SEED, chain_id (u64 LE)]."
      ],
      "type": "bytes",
      "value": "[114, 111, 108, 108, 117, 112]"
    }
  ]
};
