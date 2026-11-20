/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/neuron_receipts.json`.
 */
export type NeuronReceipts = {
  "address": "2tMDBHGbzZ2WeDdErsoFANGkNJdrgxk26FQ7jvKSufmb",
  "metadata": {
    "name": "neuronReceipts",
    "version": "0.1.0",
    "spec": "0.1.0",
    "description": "Neuron Network: batched, verifiable receipts for AI assistant model and tool calls"
  },
  "instructions": [
    {
      "name": "closeLog",
      "discriminator": [
        70,
        179,
        241,
        79,
        9,
        76,
        97,
        124
      ],
      "accounts": [
        {
          "name": "owner",
          "writable": true,
          "signer": true,
          "relations": [
            "log"
          ]
        },
        {
          "name": "log",
          "writable": true
        }
      ],
      "args": []
    },
    {
      "name": "createLog",
      "discriminator": [
        215,
        95,
        248,
        114,
        153,
        204,
        208,
        48
      ],
      "accounts": [
        {
          "name": "owner",
          "writable": true,
          "signer": true
        },
        {
          "name": "log",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "owner"
              },
              {
                "kind": "arg",
                "path": "agentId"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "agentId",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "authority",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "postBatch",
      "discriminator": [
        172,
        123,
        234,
        102,
        14,
        213,
        76,
        36
      ],
      "accounts": [
        {
          "name": "authority",
          "docs": [
            "Only signs; a relayer can pay the fee."
          ],
          "signer": true,
          "relations": [
            "log"
          ]
        },
        {
          "name": "log",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "expectedBatchIndex",
          "type": "u64"
        },
        {
          "name": "root",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "leafCount",
          "type": "u32"
        },
        {
          "name": "firstAt",
          "type": "i64"
        },
        {
          "name": "lastAt",
          "type": "i64"
        },
        {
          "name": "dataHash",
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
      "name": "setAuthority",
      "discriminator": [
        133,
        250,
        37,
        21,
        110,
        163,
        26,
        121
      ],
      "accounts": [
        {
          "name": "owner",
          "signer": true,
          "relations": [
            "log"
          ]
        },
        {
          "name": "log",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "authority",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "verifyReceipt",
      "discriminator": [
        202,
        144,
        21,
        149,
        181,
        189,
        23,
        170
      ],
      "accounts": [
        {
          "name": "log"
        }
      ],
      "args": [
        {
          "name": "batchIndex",
          "type": "u64"
        },
        {
          "name": "leaf",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "leafIndex",
          "type": "u32"
        },
        {
          "name": "proof",
          "type": {
            "vec": {
              "array": [
                "u8",
                32
              ]
            }
          }
        }
      ]
    }
  ],
  "accounts": [
    {
      "name": "receiptLog",
      "discriminator": [
        28,
        105,
        182,
        63,
        212,
        2,
        230,
        57
      ]
    }
  ],
  "events": [
    {
      "name": "authorityChanged",
      "discriminator": [
        31,
        19,
        174,
        152,
        4,
        82,
        215,
        226
      ]
    },
    {
      "name": "batchPosted",
      "discriminator": [
        154,
        80,
        3,
        154,
        143,
        131,
        227,
        239
      ]
    },
    {
      "name": "logClosed",
      "discriminator": [
        132,
        2,
        16,
        42,
        7,
        59,
        250,
        54
      ]
    },
    {
      "name": "logCreated",
      "discriminator": [
        93,
        149,
        136,
        143,
        147,
        227,
        12,
        91
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "emptyBatch",
      "msg": "A batch must contain at least one receipt"
    },
    {
      "code": 6001,
      "name": "invalidTimeRange",
      "msg": "Batch time range is invalid (first_at must be <= last_at)"
    },
    {
      "code": 6002,
      "name": "batchNotRecent",
      "msg": "That batch is no longer among the recent on-chain roots; verify it off-chain against the hash chain"
    },
    {
      "code": 6003,
      "name": "invalidProof",
      "msg": "Merkle proof does not match the batch root"
    },
    {
      "code": 6004,
      "name": "overflow",
      "msg": "Arithmetic overflow"
    },
    {
      "code": 6005,
      "name": "unexpectedBatchIndex",
      "msg": "expected_batch_index does not match the log's next batch index (already posted, or another poster got there first)"
    }
  ],
  "types": [
    {
      "name": "authorityChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "log",
            "type": "pubkey"
          },
          {
            "name": "oldAuthority",
            "type": "pubkey"
          },
          {
            "name": "newAuthority",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "batchPosted",
      "docs": [
        "One per batch. The full list of these is what an auditor replays to",
        "recompute `chain` and prove no batch was dropped or altered."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "log",
            "type": "pubkey"
          },
          {
            "name": "batchIndex",
            "type": "u64"
          },
          {
            "name": "root",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "leafCount",
            "type": "u32"
          },
          {
            "name": "firstAt",
            "type": "i64"
          },
          {
            "name": "lastAt",
            "type": "i64"
          },
          {
            "name": "dataHash",
            "docs": [
              "sha256 of the published batch file holding the full receipts."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "chain",
            "docs": [
              "Hash chain value after this batch."
            ],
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
      "name": "logClosed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "log",
            "type": "pubkey"
          },
          {
            "name": "batchCount",
            "type": "u64"
          },
          {
            "name": "receiptCount",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "logCreated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "log",
            "type": "pubkey"
          },
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "authority",
            "type": "pubkey"
          },
          {
            "name": "agentId",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "genesisChain",
            "docs": [
              "Where this log's hash chain starts (replay from here)."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "createdSlot",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "receiptLog",
      "docs": [
        "One per assistant. Constant size no matter how many receipts are posted:",
        "batches live on as events plus a hash chain, and only recent roots are kept."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "authority",
            "docs": [
              "Key allowed to post batches (the assistant's session key or its runtime)."
            ],
            "type": "pubkey"
          },
          {
            "name": "agentId",
            "docs": [
              "Same stable id the allowance uses (e.g. sha256 of the OpenHermit agent_id)."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "batchCount",
            "type": "u64"
          },
          {
            "name": "receiptCount",
            "type": "u64"
          },
          {
            "name": "chain",
            "docs": [
              "Running hash over every batch ever posted (see `merkle::next_chain`)."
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
            "name": "recent",
            "docs": [
              "Ring buffer, slot = batch_index % RECENT_BATCHES. Literal length so the IDL",
              "can describe it; the assertion below keeps it in sync with the constant."
            ],
            "type": {
              "array": [
                {
                  "defined": {
                    "name": "recentBatch"
                  }
                },
                8
              ]
            }
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "recentBatch",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "batchIndex",
            "type": "u64"
          },
          {
            "name": "root",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "leafCount",
            "docs": [
              "Zero means the slot is empty."
            ],
            "type": "u32"
          }
        ]
      }
    }
  ],
  "constants": [
    {
      "name": "receiptsSeed",
      "docs": [
        "PDA seed for an assistant's receipt log: [RECEIPTS_SEED, owner, agent_id]."
      ],
      "type": "bytes",
      "value": "[114, 101, 99, 101, 105, 112, 116, 115]"
    }
  ]
};
