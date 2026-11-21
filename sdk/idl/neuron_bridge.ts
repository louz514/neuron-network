/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/neuron_bridge.json`.
 */
export type NeuronBridge = {
  "address": "3a9bnLetTB5TRzRmLW3c6tcKQ6Qcb9cU73BhaS4Qc4ji",
  "metadata": {
    "name": "neuronBridge",
    "version": "0.1.0",
    "spec": "0.1.0",
    "description": "Neuron Network: the bridge between Solana and the Neuron rollup (deposits, wrapped tokens, withdrawals proven against settled state roots)"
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
          "name": "bridge",
          "writable": true
        }
      ],
      "args": []
    },
    {
      "name": "deposit",
      "discriminator": [
        242,
        35,
        198,
        137,
        82,
        225,
        242,
        182
      ],
      "accounts": [
        {
          "name": "depositor",
          "writable": true,
          "signer": true
        },
        {
          "name": "bridge",
          "writable": true,
          "relations": [
            "asset"
          ]
        },
        {
          "name": "asset",
          "writable": true
        },
        {
          "name": "depositorToken",
          "writable": true
        },
        {
          "name": "vault",
          "writable": true,
          "relations": [
            "asset"
          ]
        },
        {
          "name": "deposit",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  100,
                  101,
                  112,
                  111,
                  115,
                  105,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "bridge"
              },
              {
                "kind": "account",
                "path": "bridge.deposit_count",
                "account": "bridge"
              }
            ]
          }
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        },
        {
          "name": "recipient",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "finalizeWithdrawal",
      "discriminator": [
        178,
        87,
        206,
        68,
        201,
        186,
        164,
        232
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "bridge",
          "writable": true,
          "relations": [
            "asset"
          ]
        },
        {
          "name": "asset",
          "writable": true
        },
        {
          "name": "vault",
          "writable": true,
          "relations": [
            "asset"
          ]
        },
        {
          "name": "recipientToken",
          "docs": [
            "Paid out to; its owner must be the withdrawal's recipient (it's part of the",
            "rebuilt record, so any other owner fails the proof)."
          ],
          "writable": true
        },
        {
          "name": "claim",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  108,
                  97,
                  105,
                  109
                ]
              },
              {
                "kind": "account",
                "path": "bridge"
              },
              {
                "kind": "arg",
                "path": "args.withdrawal_hash"
              }
            ]
          }
        },
        {
          "name": "rollup",
          "docs": [
            "settlement program validates it again in `verify_state_root`."
          ],
          "relations": [
            "bridge"
          ]
        },
        {
          "name": "settlementProgram",
          "address": "GkewMsEjtawJfjikMb3EajZFgfSQdZpLXBxxVKTv3yqu"
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "args",
          "type": {
            "defined": {
              "name": "withdrawalProof"
            }
          }
        }
      ]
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
          "name": "bridge",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  114,
                  105,
                  100,
                  103,
                  101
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
          "name": "rollup",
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
            ],
            "program": {
              "kind": "const",
              "value": [
                234,
                14,
                44,
                169,
                45,
                95,
                130,
                202,
                40,
                40,
                146,
                75,
                18,
                61,
                174,
                4,
                37,
                173,
                221,
                151,
                72,
                212,
                45,
                194,
                128,
                20,
                197,
                115,
                54,
                236,
                241,
                84
              ]
            }
          }
        },
        {
          "name": "program",
          "address": "3a9bnLetTB5TRzRmLW3c6tcKQ6Qcb9cU73BhaS4Qc4ji"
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
            "bridge"
          ]
        },
        {
          "name": "bridge",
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
      "name": "registerAsset",
      "discriminator": [
        21,
        80,
        155,
        149,
        117,
        207,
        235,
        16
      ],
      "accounts": [
        {
          "name": "admin",
          "writable": true,
          "signer": true,
          "relations": [
            "bridge"
          ]
        },
        {
          "name": "bridge"
        },
        {
          "name": "mint"
        },
        {
          "name": "asset",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  115,
                  115,
                  101,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "bridge"
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ]
          }
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "bridge"
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ]
          }
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "depositCap",
          "type": "u64"
        }
      ]
    },
    {
      "name": "rollupInitialize",
      "discriminator": [
        228,
        42,
        42,
        206,
        199,
        168,
        61,
        207
      ],
      "accounts": [
        {
          "name": "admin",
          "writable": true,
          "signer": true
        },
        {
          "name": "rollupBridge",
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
                  112,
                  45,
                  98,
                  114,
                  105,
                  100,
                  103,
                  101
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
          "address": "3a9bnLetTB5TRzRmLW3c6tcKQ6Qcb9cU73BhaS4Qc4ji"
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
          "name": "relayer",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "rollupRelayDeposit",
      "discriminator": [
        123,
        254,
        156,
        226,
        17,
        114,
        232,
        210
      ],
      "accounts": [
        {
          "name": "relayer",
          "writable": true,
          "signer": true,
          "relations": [
            "rollupBridge"
          ]
        },
        {
          "name": "rollupBridge",
          "writable": true
        },
        {
          "name": "wrappedMint",
          "docs": [
            "Created on the first deposit of a Solana mint, with its decimals."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  119,
                  114,
                  97,
                  112,
                  112,
                  101,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "rollupBridge"
              },
              {
                "kind": "arg",
                "path": "deposit.mint"
              }
            ]
          }
        },
        {
          "name": "recipient"
        },
        {
          "name": "recipientToken",
          "docs": [
            "address only; created if it doesn't exist. Its current owner is deliberately",
            "not checked: deposits relay strictly in order, so a recipient who reassigned",
            "or closed that account must not be able to stall every deposit after theirs.",
            "Only the ATA program can create an account at this address, always as a",
            "token account of this mint, so minting to it is safe."
          ],
          "writable": true
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "associatedTokenProgram",
          "address": "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "deposit",
          "type": {
            "defined": {
              "name": "relayedDeposit"
            }
          }
        }
      ]
    },
    {
      "name": "rollupSetRelayer",
      "discriminator": [
        238,
        64,
        253,
        111,
        79,
        238,
        1,
        172
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "rollupBridge"
          ]
        },
        {
          "name": "rollupBridge",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "relayer",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "rollupWithdraw",
      "discriminator": [
        55,
        179,
        200,
        50,
        248,
        158,
        85,
        133
      ],
      "accounts": [
        {
          "name": "sender",
          "writable": true,
          "signer": true
        },
        {
          "name": "rollupBridge",
          "writable": true
        },
        {
          "name": "wrappedMint",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  119,
                  114,
                  97,
                  112,
                  112,
                  101,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "rollupBridge"
              },
              {
                "kind": "arg",
                "path": "mint"
              }
            ]
          }
        },
        {
          "name": "senderToken",
          "writable": true
        },
        {
          "name": "withdrawal",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  119,
                  105,
                  116,
                  104,
                  100,
                  114,
                  97,
                  119,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "rollup_bridge.chain_id",
                "account": "rollupBridge"
              },
              {
                "kind": "account",
                "path": "rollup_bridge.withdrawal_count",
                "account": "rollupBridge"
              }
            ]
          }
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "mint",
          "type": "pubkey"
        },
        {
          "name": "amount",
          "type": "u64"
        },
        {
          "name": "recipient",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "setDepositCap",
      "discriminator": [
        30,
        43,
        219,
        90,
        254,
        4,
        85,
        236
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "bridge"
          ]
        },
        {
          "name": "bridge",
          "relations": [
            "asset"
          ]
        },
        {
          "name": "asset",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "depositCap",
          "type": "u64"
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
            "bridge"
          ]
        },
        {
          "name": "bridge",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "paused",
          "type": "bool"
        }
      ]
    }
  ],
  "accounts": [
    {
      "name": "asset",
      "discriminator": [
        234,
        180,
        241,
        252,
        139,
        224,
        160,
        8
      ]
    },
    {
      "name": "bridge",
      "discriminator": [
        231,
        232,
        31,
        98,
        110,
        3,
        23,
        59
      ]
    },
    {
      "name": "claim",
      "discriminator": [
        155,
        70,
        22,
        176,
        123,
        215,
        246,
        102
      ]
    },
    {
      "name": "deposit",
      "discriminator": [
        148,
        146,
        121,
        66,
        207,
        173,
        21,
        227
      ]
    },
    {
      "name": "rollupBridge",
      "discriminator": [
        6,
        197,
        85,
        127,
        2,
        142,
        137,
        68
      ]
    },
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
    },
    {
      "name": "withdrawal",
      "discriminator": [
        10,
        45,
        211,
        182,
        129,
        235,
        90,
        82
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
      "name": "assetRegistered",
      "discriminator": [
        252,
        56,
        47,
        89,
        8,
        180,
        249,
        254
      ]
    },
    {
      "name": "bridgeInitialized",
      "discriminator": [
        250,
        214,
        32,
        18,
        141,
        171,
        114,
        43
      ]
    },
    {
      "name": "depositCapChanged",
      "discriminator": [
        120,
        198,
        164,
        21,
        37,
        216,
        154,
        213
      ]
    },
    {
      "name": "depositRelayed",
      "discriminator": [
        55,
        53,
        231,
        76,
        185,
        40,
        199,
        130
      ]
    },
    {
      "name": "deposited",
      "discriminator": [
        111,
        141,
        26,
        45,
        161,
        35,
        100,
        57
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
      "name": "relayerChanged",
      "discriminator": [
        66,
        161,
        178,
        141,
        179,
        181,
        255,
        99
      ]
    },
    {
      "name": "rollupBridgeInitialized",
      "discriminator": [
        113,
        151,
        210,
        86,
        3,
        226,
        108,
        106
      ]
    },
    {
      "name": "withdrawalFinalized",
      "discriminator": [
        180,
        63,
        101,
        47,
        242,
        164,
        179,
        166
      ]
    },
    {
      "name": "withdrawalRequested",
      "discriminator": [
        75,
        207,
        21,
        12,
        160,
        102,
        150,
        55
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "paused",
      "msg": "The bridge is paused by the admin"
    },
    {
      "code": 6001,
      "name": "zeroAmount",
      "msg": "Amount must be greater than zero"
    },
    {
      "code": 6002,
      "name": "depositCapExceeded",
      "msg": "This deposit would take the vault past the asset's deposit cap"
    },
    {
      "code": 6003,
      "name": "notUpgradeAuthority",
      "msg": "Only the program's upgrade authority can initialize a bridge"
    },
    {
      "code": 6004,
      "name": "notPendingAdmin",
      "msg": "Signer is not the proposed admin"
    },
    {
      "code": 6005,
      "name": "invalidRecipient",
      "msg": "Recipient must not be the default address"
    },
    {
      "code": 6006,
      "name": "proofTooLong",
      "msg": "Merkle proof is longer than a state root tree can be"
    },
    {
      "code": 6007,
      "name": "invalidProof",
      "msg": "Proof does not show this withdrawal in that state root"
    },
    {
      "code": 6008,
      "name": "wrongWithdrawalHash",
      "msg": "withdrawal_hash does not match the withdrawal"
    },
    {
      "code": 6009,
      "name": "notRelayer",
      "msg": "Only the relayer can relay deposits"
    },
    {
      "code": 6010,
      "name": "depositOutOfOrder",
      "msg": "Deposits must be relayed in order"
    },
    {
      "code": 6011,
      "name": "depositChainMismatch",
      "msg": "The deposit's chain value does not match the rollup's deposit chain"
    },
    {
      "code": 6012,
      "name": "mathOverflow",
      "msg": "Arithmetic overflow"
    },
    {
      "code": 6013,
      "name": "wrongRollup",
      "msg": "rollup is not the settlement state this bridge trusts"
    }
  ],
  "types": [
    {
      "name": "adminChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "bridge",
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
            "name": "bridge",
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
      "name": "asset",
      "docs": [
        "A Solana mint the bridge accepts, and its vault."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "bridge",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "vault",
            "docs": [
              "Token account (authority: the bridge PDA) holding every deposit of this mint."
            ],
            "type": "pubkey"
          },
          {
            "name": "decimals",
            "type": "u8"
          },
          {
            "name": "depositCap",
            "docs": [
              "A deposit may not take the amount outstanding (deposited − withdrawn) past",
              "this (raw units)."
            ],
            "type": "u64"
          },
          {
            "name": "deposited",
            "docs": [
              "Lifetime totals, raw units."
            ],
            "type": "u64"
          },
          {
            "name": "withdrawn",
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "vaultBump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "assetRegistered",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "bridge",
            "type": "pubkey"
          },
          {
            "name": "asset",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "decimals",
            "type": "u8"
          },
          {
            "name": "depositCap",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "bridge",
      "docs": [
        "One per rollup, on Solana. FIELD ORDER IS AN INTERFACE: the node's relayer reads",
        "`deposit_count` at a fixed offset (admin 8..40, pending_admin 40..72, chain_id",
        "72..80, rollup 80..112, paused 112, deposit_count 113..121, deposit_chain",
        "121..153, withdrawal_count 153..161, bump 161). Only ever append fields."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "pendingAdmin",
            "docs": [
              "Proposed new admin (two-step handover); default = none."
            ],
            "type": "pubkey"
          },
          {
            "name": "chainId",
            "type": "u64"
          },
          {
            "name": "rollup",
            "docs": [
              "neuron_settlement's RollupState for `chain_id`: the only state roots",
              "withdrawals can be proven against."
            ],
            "type": "pubkey"
          },
          {
            "name": "paused",
            "docs": [
              "Stops deposits and withdrawals."
            ],
            "type": "bool"
          },
          {
            "name": "depositCount",
            "type": "u64"
          },
          {
            "name": "depositChain",
            "docs": [
              "Hash chain over every deposit (`next_deposit_chain`); the rollup keeps the same one."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "withdrawalCount",
            "docs": [
              "Withdrawals paid out."
            ],
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "bridgeInitialized",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "bridge",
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
            "name": "rollup",
            "type": "pubkey"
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
      "name": "claim",
      "docs": [
        "A paid withdrawal. Its address is derived from the withdrawal's hash, so the",
        "same withdrawal can only ever be paid once."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "index",
            "type": "u64"
          },
          {
            "name": "recipient",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "checkpointSlot",
            "docs": [
              "The settled rollup slot whose state root proved it."
            ],
            "type": "u64"
          },
          {
            "name": "claimedAt",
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
      "name": "deposit",
      "docs": [
        "What the relayer copies to the rollup. FIELD ORDER IS AN INTERFACE (the node",
        "parses it): index 8..16, depositor 16..48, recipient 48..80, mint 80..112,",
        "amount 112..120, decimals 120, chain 121..153, slot 153..161, bump 161."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "index",
            "type": "u64"
          },
          {
            "name": "depositor",
            "type": "pubkey"
          },
          {
            "name": "recipient",
            "docs": [
              "Owner of the wrapped tokens on the rollup."
            ],
            "type": "pubkey"
          },
          {
            "name": "mint",
            "docs": [
              "The Solana mint deposited."
            ],
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "decimals",
            "type": "u8"
          },
          {
            "name": "chain",
            "docs": [
              "The bridge's deposit chain after this deposit."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "slot",
            "docs": [
              "Solana slot of the deposit."
            ],
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "depositCapChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "asset",
            "type": "pubkey"
          },
          {
            "name": "depositCap",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "depositRelayed",
      "docs": [
        "A Solana deposit, minted as wrapped tokens on the rollup."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "rollupBridge",
            "type": "pubkey"
          },
          {
            "name": "index",
            "type": "u64"
          },
          {
            "name": "recipient",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "wrappedMint",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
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
      "name": "deposited",
      "docs": [
        "Tokens locked on Solana, to be minted on the rollup."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "bridge",
            "type": "pubkey"
          },
          {
            "name": "index",
            "type": "u64"
          },
          {
            "name": "depositor",
            "type": "pubkey"
          },
          {
            "name": "recipient",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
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
      "name": "pauseChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "bridge",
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
      "name": "relayedDeposit",
      "docs": [
        "A Solana `Deposit` record, as the relayer read it (at finalized commitment)."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "index",
            "type": "u64"
          },
          {
            "name": "depositor",
            "type": "pubkey"
          },
          {
            "name": "recipient",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "docs": [
              "The Solana mint."
            ],
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "decimals",
            "type": "u8"
          },
          {
            "name": "chain",
            "docs": [
              "The Solana bridge's deposit chain after this deposit."
            ],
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
      "name": "relayerChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "rollupBridge",
            "type": "pubkey"
          },
          {
            "name": "oldRelayer",
            "type": "pubkey"
          },
          {
            "name": "newRelayer",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "rollupBridge",
      "docs": [
        "The rollup's half of the bridge. FIELD ORDER IS AN INTERFACE (the node reads it):",
        "admin 8..40, relayer 40..72, chain_id 72..80, next_deposit 80..88,",
        "deposit_chain 88..120, withdrawal_count 120..128, bump 128."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "relayer",
            "docs": [
              "The only key that may relay deposits (the node's relayer)."
            ],
            "type": "pubkey"
          },
          {
            "name": "chainId",
            "type": "u64"
          },
          {
            "name": "nextDeposit",
            "docs": [
              "Index of the next Solana deposit to relay."
            ],
            "type": "u64"
          },
          {
            "name": "depositChain",
            "docs": [
              "Same chain as `Bridge::deposit_chain` after `next_deposit` deposits."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "withdrawalCount",
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "rollupBridgeInitialized",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "rollupBridge",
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
            "name": "relayer",
            "type": "pubkey"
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
      "name": "withdrawal",
      "docs": [
        "A withdrawal, written on the rollup and never changed or closed: Solana pays it",
        "out against any settled state root that contains it."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "index",
            "type": "u64"
          },
          {
            "name": "sender",
            "docs": [
              "Who burned the wrapped tokens on the rollup."
            ],
            "type": "pubkey"
          },
          {
            "name": "recipient",
            "docs": [
              "Owner of the token account paid on Solana."
            ],
            "type": "pubkey"
          },
          {
            "name": "mint",
            "docs": [
              "The Solana mint paid out."
            ],
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "slot",
            "docs": [
              "Rollup slot of the withdrawal."
            ],
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "withdrawalFinalized",
      "docs": [
        "A rollup withdrawal, proven against a settled state root and paid on Solana."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "bridge",
            "type": "pubkey"
          },
          {
            "name": "index",
            "type": "u64"
          },
          {
            "name": "withdrawalHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "recipient",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "checkpointSlot",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "withdrawalProof",
      "docs": [
        "Everything needed to rebuild the rollup's withdrawal account and prove it."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "checkpointSlot",
            "docs": [
              "The settled checkpoint (rollup slot) and its state root."
            ],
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
          },
          {
            "name": "withdrawalHash",
            "docs": [
              "`withdrawal_hash(chain_id, withdrawal)`: seeds the claim marker."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "index",
            "type": "u64"
          },
          {
            "name": "sender",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "slot",
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "lamports",
            "docs": [
              "The record account's lamports at that checkpoint (part of its leaf)."
            ],
            "type": "u64"
          },
          {
            "name": "leafIndex",
            "docs": [
              "Its position in the state root tree, and the sibling path."
            ],
            "type": "u32"
          },
          {
            "name": "leafCount",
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
    },
    {
      "name": "withdrawalRequested",
      "docs": [
        "Wrapped tokens burned on the rollup, payable on Solana once a checkpoint",
        "containing the withdrawal has settled."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "rollupBridge",
            "type": "pubkey"
          },
          {
            "name": "withdrawal",
            "type": "pubkey"
          },
          {
            "name": "index",
            "type": "u64"
          },
          {
            "name": "sender",
            "type": "pubkey"
          },
          {
            "name": "recipient",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "slot",
            "type": "u64"
          }
        ]
      }
    }
  ],
  "constants": [
    {
      "name": "assetSeed",
      "docs": [
        "One per bridged mint: [ASSET_SEED, bridge, mint]."
      ],
      "type": "bytes",
      "value": "[97, 115, 115, 101, 116]"
    },
    {
      "name": "bridgeSeed",
      "docs": [
        "One bridge per rollup: [BRIDGE_SEED, chain_id (u64 LE)]."
      ],
      "type": "bytes",
      "value": "[98, 114, 105, 100, 103, 101]"
    },
    {
      "name": "claimSeed",
      "docs": [
        "Marks a withdrawal paid: [CLAIM_SEED, bridge, withdrawal hash]."
      ],
      "type": "bytes",
      "value": "[99, 108, 97, 105, 109]"
    },
    {
      "name": "depositSeed",
      "docs": [
        "One record per deposit, for the relayer: [DEPOSIT_SEED, bridge, index (u64 LE)]."
      ],
      "type": "bytes",
      "value": "[100, 101, 112, 111, 115, 105, 116]"
    },
    {
      "name": "rollupBridgeSeed",
      "docs": [
        "The rollup's half of the bridge: [ROLLUP_BRIDGE_SEED, chain_id (u64 LE)]."
      ],
      "type": "bytes",
      "value": "[114, 111, 108, 108, 117, 112, 45, 98, 114, 105, 100, 103, 101]"
    },
    {
      "name": "vaultSeed",
      "docs": [
        "The token account holding an asset's deposits: [VAULT_SEED, bridge, mint]."
      ],
      "type": "bytes",
      "value": "[118, 97, 117, 108, 116]"
    },
    {
      "name": "withdrawalSeed",
      "docs": [
        "A withdrawal record, proven on Solana: [WITHDRAWAL_SEED, chain_id (u64 LE), index (u64 LE)]."
      ],
      "type": "bytes",
      "value": "[119, 105, 116, 104, 100, 114, 97, 119, 97, 108]"
    },
    {
      "name": "wrappedSeed",
      "docs": [
        "The wrapped mint of a Solana mint: [WRAPPED_SEED, rollup bridge, Solana mint]."
      ],
      "type": "bytes",
      "value": "[119, 114, 97, 112, 112, 101, 100]"
    }
  ]
};
