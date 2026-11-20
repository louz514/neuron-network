/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/neuron_allowance.json`.
 */
export type NeuronAllowance = {
  "address": "2ijbmFkxMRdwUYygdGfRwWW82zn3jjVbmZPHHsQbgKuh",
  "metadata": {
    "name": "neuronAllowance",
    "version": "0.1.0",
    "spec": "0.1.0",
    "description": "Neuron Network: USDC allowances for AI assistants, enforced on Solana"
  },
  "instructions": [
    {
      "name": "addPayee",
      "discriminator": [
        248,
        28,
        137,
        95,
        9,
        128,
        223,
        82
      ],
      "accounts": [
        {
          "name": "owner",
          "writable": true,
          "signer": true,
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "allowance",
          "writable": true
        },
        {
          "name": "payeeEntry",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  97,
                  121,
                  101,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "allowance"
              },
              {
                "kind": "arg",
                "path": "payee"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        },
        {
          "name": "eventAuthority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  95,
                  95,
                  101,
                  118,
                  101,
                  110,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "program"
        }
      ],
      "args": [
        {
          "name": "payee",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "approveRequest",
      "discriminator": [
        89,
        68,
        167,
        104,
        93,
        25,
        178,
        205
      ],
      "accounts": [
        {
          "name": "owner",
          "signer": true,
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "allowance",
          "writable": true,
          "relations": [
            "request"
          ]
        },
        {
          "name": "request",
          "writable": true
        },
        {
          "name": "mint",
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "vault",
          "writable": true,
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "destination",
          "docs": [
            "Must still belong to the wallet the owner was shown when the request was made."
          ],
          "writable": true,
          "relations": [
            "request"
          ]
        },
        {
          "name": "rentRefund",
          "writable": true
        },
        {
          "name": "tokenProgram"
        },
        {
          "name": "eventAuthority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  95,
                  95,
                  101,
                  118,
                  101,
                  110,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "program"
        }
      ],
      "args": []
    },
    {
      "name": "cancelRequest",
      "discriminator": [
        65,
        196,
        177,
        247,
        83,
        151,
        33,
        130
      ],
      "accounts": [
        {
          "name": "signer",
          "signer": true
        },
        {
          "name": "allowance",
          "writable": true,
          "relations": [
            "request"
          ]
        },
        {
          "name": "request",
          "writable": true
        },
        {
          "name": "rentRefund",
          "writable": true
        },
        {
          "name": "eventAuthority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  95,
                  95,
                  101,
                  118,
                  101,
                  110,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "program"
        }
      ],
      "args": []
    },
    {
      "name": "closeAllowance",
      "docs": [
        "Fire the assistant: return the balance and close everything."
      ],
      "discriminator": [
        44,
        1,
        39,
        90,
        179,
        29,
        42,
        161
      ],
      "accounts": [
        {
          "name": "owner",
          "writable": true,
          "signer": true,
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "allowance",
          "writable": true
        },
        {
          "name": "mint",
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "vault",
          "writable": true,
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "destination",
          "docs": [
            "Receives whatever is left in the vault."
          ],
          "writable": true
        },
        {
          "name": "tokenProgram"
        },
        {
          "name": "eventAuthority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  95,
                  95,
                  101,
                  118,
                  101,
                  110,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "program"
        }
      ],
      "args": []
    },
    {
      "name": "createAllowance",
      "docs": [
        "Owner creates an allowance and its vault for one assistant."
      ],
      "discriminator": [
        190,
        211,
        142,
        34,
        59,
        121,
        122,
        141
      ],
      "accounts": [
        {
          "name": "owner",
          "writable": true,
          "signer": true
        },
        {
          "name": "allowance",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  108,
                  108,
                  111,
                  119,
                  97,
                  110,
                  99,
                  101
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
          "name": "mint",
          "docs": [
            "Classic SPL Token mints only (USDC is one). Token-2022 extensions such as",
            "transfer hooks, transfer fees or a permanent delegate would lock the vault,",
            "misreport amounts, or let the issuer move funds outside the rules."
          ]
        },
        {
          "name": "vault",
          "docs": [
            "`init_if_needed`: anyone can create an ATA for any owner, so with a plain",
            "`init` an attacker could block this allowance by pre-creating its vault.",
            "Anchor still checks the mint, authority and token program of an existing one."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "account",
                "path": "allowance"
              },
              {
                "kind": "account",
                "path": "tokenProgram"
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89
              ]
            }
          }
        },
        {
          "name": "tokenProgram"
        },
        {
          "name": "associatedTokenProgram",
          "address": "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        },
        {
          "name": "eventAuthority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  95,
                  95,
                  101,
                  118,
                  101,
                  110,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "program"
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
          "name": "agent",
          "type": "pubkey"
        },
        {
          "name": "rules",
          "type": {
            "defined": {
              "name": "allowanceRules"
            }
          }
        }
      ]
    },
    {
      "name": "removePayee",
      "discriminator": [
        107,
        214,
        166,
        252,
        91,
        122,
        83,
        219
      ],
      "accounts": [
        {
          "name": "owner",
          "writable": true,
          "signer": true,
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "allowance",
          "writable": true,
          "relations": [
            "payeeEntry"
          ]
        },
        {
          "name": "payeeEntry",
          "writable": true
        },
        {
          "name": "eventAuthority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  95,
                  95,
                  101,
                  118,
                  101,
                  110,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "program"
        }
      ],
      "args": []
    },
    {
      "name": "requestSpend",
      "docs": [
        "Assistant asks the owner for a payment outside its rules."
      ],
      "discriminator": [
        127,
        12,
        23,
        75,
        137,
        178,
        148,
        71
      ],
      "accounts": [
        {
          "name": "agent",
          "signer": true,
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "payer",
          "docs": [
            "Pays rent for the request account (the assistant or a relayer)."
          ],
          "writable": true,
          "signer": true
        },
        {
          "name": "allowance",
          "writable": true
        },
        {
          "name": "destination"
        },
        {
          "name": "request",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "allowance"
              },
              {
                "kind": "account",
                "path": "allowance.request_count",
                "account": "allowance"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        },
        {
          "name": "eventAuthority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  95,
                  95,
                  101,
                  118,
                  101,
                  110,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "program"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        },
        {
          "name": "memo",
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
      "name": "setAgent",
      "discriminator": [
        154,
        74,
        121,
        91,
        137,
        19,
        101,
        166
      ],
      "accounts": [
        {
          "name": "owner",
          "signer": true,
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "allowance",
          "writable": true
        },
        {
          "name": "eventAuthority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  95,
                  95,
                  101,
                  118,
                  101,
                  110,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "program"
        }
      ],
      "args": [
        {
          "name": "agent",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "setPaused",
      "docs": [
        "The Pause button."
      ],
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
          "name": "owner",
          "signer": true,
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "allowance",
          "writable": true
        },
        {
          "name": "eventAuthority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  95,
                  95,
                  101,
                  118,
                  101,
                  110,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "program"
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
      "name": "spend",
      "docs": [
        "Assistant pays within its rules."
      ],
      "discriminator": [
        242,
        205,
        255,
        87,
        101,
        217,
        245,
        57
      ],
      "accounts": [
        {
          "name": "agent",
          "docs": [
            "The assistant's session key. Only signs; a relayer can pay the fee."
          ],
          "signer": true,
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "allowance",
          "writable": true
        },
        {
          "name": "mint",
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "vault",
          "writable": true,
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "destination",
          "writable": true
        },
        {
          "name": "payeeEntry",
          "docs": [
            "Required when the allowance restricts payees: the allowlist entry for",
            "the destination's owner."
          ],
          "optional": true
        },
        {
          "name": "tokenProgram"
        },
        {
          "name": "eventAuthority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  95,
                  95,
                  101,
                  118,
                  101,
                  110,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "program"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        },
        {
          "name": "memo",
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
      "name": "updateRules",
      "discriminator": [
        9,
        156,
        238,
        50,
        25,
        101,
        141,
        28
      ],
      "accounts": [
        {
          "name": "owner",
          "signer": true,
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "allowance",
          "writable": true
        },
        {
          "name": "eventAuthority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  95,
                  95,
                  101,
                  118,
                  101,
                  110,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "program"
        }
      ],
      "args": [
        {
          "name": "rules",
          "type": {
            "defined": {
              "name": "allowanceRules"
            }
          }
        }
      ]
    },
    {
      "name": "withdraw",
      "discriminator": [
        183,
        18,
        70,
        156,
        148,
        109,
        161,
        34
      ],
      "accounts": [
        {
          "name": "owner",
          "signer": true,
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "allowance"
        },
        {
          "name": "mint",
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "vault",
          "writable": true,
          "relations": [
            "allowance"
          ]
        },
        {
          "name": "destination",
          "writable": true
        },
        {
          "name": "tokenProgram"
        },
        {
          "name": "eventAuthority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  95,
                  95,
                  101,
                  118,
                  101,
                  110,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "program"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    }
  ],
  "accounts": [
    {
      "name": "allowance",
      "discriminator": [
        144,
        8,
        184,
        213,
        49,
        248,
        73,
        131
      ]
    },
    {
      "name": "payeeEntry",
      "discriminator": [
        255,
        37,
        128,
        234,
        112,
        26,
        39,
        5
      ]
    },
    {
      "name": "spendRequest",
      "discriminator": [
        71,
        251,
        215,
        71,
        98,
        153,
        90,
        25
      ]
    }
  ],
  "events": [
    {
      "name": "agentChanged",
      "discriminator": [
        248,
        6,
        169,
        87,
        197,
        255,
        16,
        191
      ]
    },
    {
      "name": "allowanceClosed",
      "discriminator": [
        178,
        144,
        226,
        243,
        156,
        184,
        108,
        204
      ]
    },
    {
      "name": "allowanceCreated",
      "discriminator": [
        94,
        39,
        221,
        99,
        199,
        20,
        181,
        101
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
      "name": "payeeAdded",
      "discriminator": [
        3,
        246,
        5,
        50,
        2,
        252,
        12,
        195
      ]
    },
    {
      "name": "payeeRemoved",
      "discriminator": [
        186,
        151,
        150,
        29,
        118,
        119,
        0,
        177
      ]
    },
    {
      "name": "requestCancelled",
      "discriminator": [
        91,
        56,
        197,
        156,
        87,
        157,
        214,
        67
      ]
    },
    {
      "name": "rulesUpdated",
      "discriminator": [
        100,
        24,
        7,
        239,
        176,
        206,
        193,
        94
      ]
    },
    {
      "name": "spendRequested",
      "discriminator": [
        144,
        207,
        254,
        247,
        81,
        146,
        84,
        87
      ]
    },
    {
      "name": "spent",
      "discriminator": [
        43,
        51,
        164,
        100,
        191,
        244,
        174,
        98
      ]
    },
    {
      "name": "withdrawn",
      "discriminator": [
        20,
        89,
        223,
        198,
        194,
        124,
        219,
        13
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "paused",
      "msg": "This assistant is paused"
    },
    {
      "code": 6001,
      "name": "zeroAmount",
      "msg": "Amount must be greater than zero"
    },
    {
      "code": 6002,
      "name": "needsApproval",
      "msg": "Amount is above the ask-first threshold; create a spend request instead"
    },
    {
      "code": 6003,
      "name": "overPeriodLimit",
      "msg": "Spend would exceed this period's allowance; create a spend request instead"
    },
    {
      "code": 6004,
      "name": "payeeNotAllowed",
      "msg": "Payee is not on this allowance's allowlist"
    },
    {
      "code": 6005,
      "name": "invalidPeriod",
      "msg": "Period length must be greater than zero seconds"
    },
    {
      "code": 6006,
      "name": "mintMismatch",
      "msg": "Token account mint does not match the allowance mint"
    },
    {
      "code": 6007,
      "name": "destinationIsVault",
      "msg": "The vault cannot pay itself"
    },
    {
      "code": 6008,
      "name": "unauthorized",
      "msg": "Only the owner or the assistant can cancel a spend request"
    },
    {
      "code": 6009,
      "name": "pendingRequests",
      "msg": "Resolve pending spend requests before closing the allowance"
    },
    {
      "code": 6010,
      "name": "payeesRemaining",
      "msg": "Remove all allowlisted payees before closing the allowance"
    },
    {
      "code": 6011,
      "name": "overflow",
      "msg": "Arithmetic overflow"
    },
    {
      "code": 6012,
      "name": "unsupportedMint",
      "msg": "Only classic SPL Token mints are supported (Token-2022 extensions could bypass the rules)"
    },
    {
      "code": 6013,
      "name": "destinationOwnerChanged",
      "msg": "The destination token account changed owner since the request was made"
    },
    {
      "code": 6014,
      "name": "staleRequest",
      "msg": "This request was made by a session key that has since been replaced; cancel it instead"
    },
    {
      "code": 6015,
      "name": "tooManyPendingRequests",
      "msg": "Too many pending spend requests; approve or cancel some first"
    }
  ],
  "types": [
    {
      "name": "agentChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "allowance",
            "type": "pubkey"
          },
          {
            "name": "oldAgent",
            "type": "pubkey"
          },
          {
            "name": "newAgent",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "allowance",
      "docs": [
        "One allowance per (owner, assistant). Holds the rules and owns the USDC vault."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "agent",
            "docs": [
              "Session key the assistant signs with. Rotating it revokes the old key instantly."
            ],
            "type": "pubkey"
          },
          {
            "name": "agentId",
            "docs": [
              "Stable assistant id (e.g. sha256 of the OpenHermit agent_id). PDA seed, so it",
              "survives session-key rotation."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "vault",
            "docs": [
              "Associated token account of this PDA for `mint`."
            ],
            "type": "pubkey"
          },
          {
            "name": "periodLimit",
            "type": "u64"
          },
          {
            "name": "periodSeconds",
            "type": "i64"
          },
          {
            "name": "periodStart",
            "type": "i64"
          },
          {
            "name": "spentInPeriod",
            "docs": [
              "Autonomous spend so far this period. Owner-approved requests don't count."
            ],
            "type": "u64"
          },
          {
            "name": "approvalThreshold",
            "type": "u64"
          },
          {
            "name": "restrictPayees",
            "type": "bool"
          },
          {
            "name": "paused",
            "docs": [
              "The Pause button. Blocks all assistant actions; the owner can still act."
            ],
            "type": "bool"
          },
          {
            "name": "requestCount",
            "docs": [
              "Monotonic id for the next spend request."
            ],
            "type": "u64"
          },
          {
            "name": "pendingRequests",
            "type": "u32"
          },
          {
            "name": "payeeCount",
            "docs": [
              "Number of allowlist entries; must be zero to close."
            ],
            "type": "u32"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "allowanceClosed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "allowance",
            "type": "pubkey"
          },
          {
            "name": "returnedAmount",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "allowanceCreated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "allowance",
            "type": "pubkey"
          },
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "agent",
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
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "vault",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "allowanceRules",
      "docs": [
        "The rules an owner sets for an assistant. Shown to users as:",
        "\"Spend up to $20 a week\" / \"Ask me before anything over $10\" / \"Only buy from these stores\"."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "periodLimit",
            "docs": [
              "Max the assistant may spend on its own per period, in mint base units."
            ],
            "type": "u64"
          },
          {
            "name": "periodSeconds",
            "docs": [
              "Period length in seconds (604_800 = one week)."
            ],
            "type": "i64"
          },
          {
            "name": "approvalThreshold",
            "docs": [
              "Single payments above this need the owner's approval (a spend request)."
            ],
            "type": "u64"
          },
          {
            "name": "restrictPayees",
            "docs": [
              "When true, the assistant may only pay wallets on the allowlist."
            ],
            "type": "bool"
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
            "name": "allowance",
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
      "name": "payeeAdded",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "allowance",
            "type": "pubkey"
          },
          {
            "name": "payee",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "payeeEntry",
      "docs": [
        "Presence of this PDA means `payee` is on the allowance's allowlist."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "allowance",
            "type": "pubkey"
          },
          {
            "name": "payee",
            "docs": [
              "Wallet (token account owner) allowed to receive payments."
            ],
            "type": "pubkey"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "payeeRemoved",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "allowance",
            "type": "pubkey"
          },
          {
            "name": "payee",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "requestCancelled",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "allowance",
            "type": "pubkey"
          },
          {
            "name": "requestId",
            "type": "u64"
          },
          {
            "name": "cancelledBy",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "rulesUpdated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "allowance",
            "type": "pubkey"
          },
          {
            "name": "periodLimit",
            "type": "u64"
          },
          {
            "name": "periodSeconds",
            "type": "i64"
          },
          {
            "name": "approvalThreshold",
            "type": "u64"
          },
          {
            "name": "restrictPayees",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "spendRequest",
      "docs": [
        "A payment outside the rules, waiting for the owner (\"Found a $274 flight. Book it?\")."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "allowance",
            "type": "pubkey"
          },
          {
            "name": "id",
            "type": "u64"
          },
          {
            "name": "destination",
            "docs": [
              "Token account that receives the funds if approved."
            ],
            "type": "pubkey"
          },
          {
            "name": "destinationOwner",
            "docs": [
              "Owner of `destination` when the request was made: what the owner reviews.",
              "Approval fails if the account's owner has changed since."
            ],
            "type": "pubkey"
          },
          {
            "name": "agent",
            "docs": [
              "Session key that made the request. Approval fails if it has been rotated out."
            ],
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "memo",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "payer",
            "docs": [
              "Who paid rent for this account; refunded on approve or cancel."
            ],
            "type": "pubkey"
          },
          {
            "name": "createdAt",
            "type": "i64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "spendRequested",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "allowance",
            "type": "pubkey"
          },
          {
            "name": "requestId",
            "type": "u64"
          },
          {
            "name": "destination",
            "type": "pubkey"
          },
          {
            "name": "destinationOwner",
            "docs": [
              "Wallet that owns `destination`: what the owner should be shown."
            ],
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "memo",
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
      "name": "spent",
      "docs": [
        "Emitted for every payment out of the vault, whether the assistant spent",
        "within its rules (`request_id = None`) or the owner approved a request."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "allowance",
            "type": "pubkey"
          },
          {
            "name": "destination",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "memo",
            "docs": [
              "Hash linking this payment to its off-chain receipt / purpose."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "requestId",
            "type": {
              "option": "u64"
            }
          },
          {
            "name": "spentInPeriod",
            "type": "u64"
          },
          {
            "name": "periodStart",
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "withdrawn",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "allowance",
            "type": "pubkey"
          },
          {
            "name": "destination",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          }
        ]
      }
    }
  ],
  "constants": [
    {
      "name": "allowanceSeed",
      "docs": [
        "PDA seed for an assistant's allowance: [ALLOWANCE_SEED, owner, agent_id]."
      ],
      "type": "bytes",
      "value": "[97, 108, 108, 111, 119, 97, 110, 99, 101]"
    },
    {
      "name": "maxPendingRequests",
      "docs": [
        "Cap on open spend requests, so a looping or compromised agent can't pile up",
        "rent-locked accounts the owner has to cancel one by one."
      ],
      "type": "u32",
      "value": "16"
    },
    {
      "name": "payeeSeed",
      "docs": [
        "PDA seed for an allowlisted payee: [PAYEE_SEED, allowance, payee_wallet]."
      ],
      "type": "bytes",
      "value": "[112, 97, 121, 101, 101]"
    },
    {
      "name": "requestSeed",
      "docs": [
        "PDA seed for a pending spend request: [REQUEST_SEED, allowance, request_id (u64 LE)]."
      ],
      "type": "bytes",
      "value": "[114, 101, 113, 117, 101, 115, 116]"
    }
  ]
};
