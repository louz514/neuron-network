/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/neuron_check.json`.
 */
export type NeuronCheck = {
  "address": "7ih4Mk7A2waGDDDCLMhBRVW3qv4pBqMybYzYiTfoXzsN",
  "metadata": {
    "name": "neuronCheck",
    "version": "0.1.0",
    "spec": "0.1.0",
    "description": "Neuron Network: a check a wallet adds to its own transactions, enforced on Solana"
  },
  "instructions": [
    {
      "name": "addContact",
      "docs": [
        "Authority saves a contact. Addresses that look like it will be refused."
      ],
      "discriminator": [
        184,
        47,
        126,
        40,
        45,
        107,
        85,
        172
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "rules"
          ]
        },
        {
          "name": "rules",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "contact",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "begin",
      "docs": [
        "The check's first step, before everything else in the transaction."
      ],
      "discriminator": [
        35,
        150,
        31,
        42,
        98,
        141,
        116,
        108
      ],
      "accounts": [
        {
          "name": "wallet",
          "docs": [
            "The wallet the transaction spends from."
          ],
          "signer": true,
          "relations": [
            "rules"
          ]
        },
        {
          "name": "rules",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  117,
                  108,
                  101,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "wallet"
              }
            ]
          }
        },
        {
          "name": "instructions",
          "docs": [
            "The transaction's own instructions."
          ],
          "address": "Sysvar1nstructions1111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "closeRules",
      "docs": [
        "Authority closes the rules and gets the rent back."
      ],
      "discriminator": [
        21,
        128,
        118,
        128,
        216,
        83,
        134,
        207
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "rules"
          ]
        },
        {
          "name": "rules",
          "writable": true
        },
        {
          "name": "recipient",
          "writable": true
        }
      ],
      "args": []
    },
    {
      "name": "end",
      "docs": [
        "The check's last step. It fails, and the transaction with it, if a rule was broken."
      ],
      "discriminator": [
        180,
        160,
        249,
        217,
        194,
        121,
        70,
        16
      ],
      "accounts": [
        {
          "name": "wallet",
          "docs": [
            "The wallet being checked. It signed `begin`."
          ],
          "relations": [
            "rules"
          ]
        },
        {
          "name": "rules",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  117,
                  108,
                  101,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "wallet"
              }
            ]
          }
        },
        {
          "name": "instructions",
          "docs": [
            "The transaction's own instructions."
          ],
          "address": "Sysvar1nstructions1111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "initRules",
      "docs": [
        "Wallet makes its rules: who may change them, how long a period is, and how much SOL",
        "may leave in one."
      ],
      "discriminator": [
        21,
        127,
        246,
        37,
        36,
        140,
        232,
        50
      ],
      "accounts": [
        {
          "name": "wallet",
          "docs": [
            "The wallet the rules are for."
          ],
          "signer": true
        },
        {
          "name": "payer",
          "docs": [
            "Pays the rules account's rent (the wallet itself, or anyone for it)."
          ],
          "writable": true,
          "signer": true
        },
        {
          "name": "rules",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  117,
                  108,
                  101,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "wallet"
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
          "name": "authority",
          "type": "pubkey"
        },
        {
          "name": "periodSeconds",
          "type": "i64"
        },
        {
          "name": "solLimit",
          "type": "u64"
        }
      ]
    },
    {
      "name": "removeContact",
      "docs": [
        "Authority removes a contact."
      ],
      "discriminator": [
        2,
        132,
        185,
        93,
        96,
        119,
        186,
        89
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "rules"
          ]
        },
        {
          "name": "rules",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "contact",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "setAuthority",
      "docs": [
        "Authority hands the rules to another key."
      ],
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
          "name": "authority",
          "signer": true,
          "relations": [
            "rules"
          ]
        },
        {
          "name": "rules",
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
      "name": "setLimits",
      "docs": [
        "Authority changes the period and the SOL limit."
      ],
      "discriminator": [
        207,
        50,
        250,
        67,
        211,
        33,
        70,
        91
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "rules"
          ]
        },
        {
          "name": "rules",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "periodSeconds",
          "type": "i64"
        },
        {
          "name": "solLimit",
          "type": "u64"
        }
      ]
    },
    {
      "name": "setTokenLimit",
      "docs": [
        "Authority sets how much of a token may leave in a period, or takes the token off the list."
      ],
      "discriminator": [
        216,
        80,
        182,
        245,
        223,
        87,
        77,
        53
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "rules"
          ]
        },
        {
          "name": "rules",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "mint",
          "type": "pubkey"
        },
        {
          "name": "limit",
          "type": {
            "option": "u64"
          }
        }
      ]
    }
  ],
  "accounts": [
    {
      "name": "walletRules",
      "discriminator": [
        50,
        151,
        8,
        53,
        7,
        207,
        166,
        119
      ]
    }
  ],
  "events": [
    {
      "name": "checked",
      "discriminator": [
        104,
        222,
        171,
        109,
        20,
        227,
        82,
        102
      ]
    },
    {
      "name": "rulesChanged",
      "discriminator": [
        246,
        127,
        52,
        2,
        91,
        27,
        175,
        157
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "notFirst",
      "msg": "The check has to come before everything else in the transaction"
    },
    {
      "code": 6001,
      "name": "noEnd",
      "msg": "The transaction has to finish with the check's closing step for this wallet"
    },
    {
      "code": 6002,
      "name": "notLast",
      "msg": "The check's closing step has to be the last instruction"
    },
    {
      "code": 6003,
      "name": "notTopLevel",
      "msg": "The check can't be called by another program"
    },
    {
      "code": 6004,
      "name": "alreadyBegun",
      "msg": "This transaction is already being checked"
    },
    {
      "code": 6005,
      "name": "notBegun",
      "msg": "The check's closing step has nothing to close: the check never began"
    },
    {
      "code": 6006,
      "name": "rulesLocked",
      "msg": "A checked transaction can't use this program for anything else, and rules can't change inside one"
    },
    {
      "code": 6007,
      "name": "accountNotListed",
      "msg": "An account this transaction can change wasn't shown to the check"
    },
    {
      "code": 6008,
      "name": "tooManyAccounts",
      "msg": "This transaction can change more of the wallet's token accounts than one check covers"
    },
    {
      "code": 6009,
      "name": "controlHandedOver",
      "msg": "This transaction would hand control of the wallet or one of its token accounts to someone else"
    },
    {
      "code": 6010,
      "name": "delegateAdded",
      "msg": "This transaction would let someone else spend from one of the wallet's token accounts"
    },
    {
      "code": 6011,
      "name": "overLimit",
      "msg": "More would leave the wallet than its limit for this period allows"
    },
    {
      "code": 6012,
      "name": "noLimitForToken",
      "msg": "A token would leave the wallet that has no limit set"
    },
    {
      "code": 6013,
      "name": "lookalikeContact",
      "msg": "An address in this transaction looks like one of the wallet's contacts and isn't that contact"
    },
    {
      "code": 6014,
      "name": "tooManyContacts",
      "msg": "The contact list is full"
    },
    {
      "code": 6015,
      "name": "tooManyTokens",
      "msg": "The token list is full"
    },
    {
      "code": 6016,
      "name": "invalidPeriod",
      "msg": "Period length must be greater than zero seconds"
    },
    {
      "code": 6017,
      "name": "overflow",
      "msg": "Arithmetic overflow"
    }
  ],
  "types": [
    {
      "name": "checked",
      "docs": [
        "A transaction passed the check."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "wallet",
            "type": "pubkey"
          },
          {
            "name": "solOut",
            "docs": [
              "Lamports that left the wallet in this transaction."
            ],
            "type": "u64"
          },
          {
            "name": "solSpent",
            "docs": [
              "How much has left this period, this transaction included."
            ],
            "type": "u64"
          },
          {
            "name": "watched",
            "docs": [
              "Token accounts of the wallet the transaction could change."
            ],
            "type": "u8"
          },
          {
            "name": "tokensOut",
            "docs": [
              "Tokens of which some left the wallet."
            ],
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "rulesChanged",
      "docs": [
        "A wallet's rules were made or changed."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "wallet",
            "type": "pubkey"
          },
          {
            "name": "authority",
            "type": "pubkey"
          },
          {
            "name": "periodSeconds",
            "type": "i64"
          },
          {
            "name": "solLimit",
            "type": "u64"
          },
          {
            "name": "tokens",
            "type": "u8"
          },
          {
            "name": "contacts",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "tokenLimit",
      "docs": [
        "How much of one token may leave the wallet in a period."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "limit",
            "docs": [
              "In the token's smallest unit."
            ],
            "type": "u64"
          },
          {
            "name": "spent",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "walletRules",
      "docs": [
        "A wallet's rules, and what one transaction looked like when its check began."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "wallet",
            "type": "pubkey"
          },
          {
            "name": "authority",
            "docs": [
              "Who may change the rules: the wallet itself, or a second key kept apart from it."
            ],
            "type": "pubkey"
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
            "name": "solLimit",
            "docs": [
              "Lamports that may leave the wallet in a period, and how many have."
            ],
            "type": "u64"
          },
          {
            "name": "solSpent",
            "type": "u64"
          },
          {
            "name": "tokens",
            "docs": [
              "A token with no limit here can't leave the wallet in a checked transaction."
            ],
            "type": {
              "vec": {
                "defined": {
                  "name": "tokenLimit"
                }
              }
            }
          },
          {
            "name": "contacts",
            "docs": [
              "The marks of the wallet's saved contacts (see `marks`)."
            ],
            "type": {
              "vec": {
                "array": [
                  "u8",
                  16
                ]
              }
            }
          },
          {
            "name": "open",
            "docs": [
              "True from `begin` to `end`, which are always in one transaction."
            ],
            "type": "bool"
          },
          {
            "name": "lamportsBefore",
            "docs": [
              "The SOL the wallet and its watched token accounts held when the check began."
            ],
            "type": "u64"
          },
          {
            "name": "watched",
            "type": {
              "vec": {
                "defined": {
                  "name": "watched"
                }
              }
            }
          },
          {
            "name": "passed",
            "docs": [
              "Transactions that have passed the check."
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
      "name": "watched",
      "docs": [
        "One of the wallet's token accounts as it was when the check began."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "account",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "docs": [
              "Its tokens. For wrapped SOL, the lamports past its rent reserve."
            ],
            "type": "u64"
          },
          {
            "name": "delegate",
            "docs": [
              "Who else could move tokens out (the default key: nobody), and how many."
            ],
            "type": "pubkey"
          },
          {
            "name": "delegated",
            "type": "u64"
          },
          {
            "name": "closeAuthority",
            "docs": [
              "Who else could close the account (the default key: nobody)."
            ],
            "type": "pubkey"
          }
        ]
      }
    }
  ]
};
