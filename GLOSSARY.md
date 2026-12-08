# arca

arca keeps a Node project's secrets out of `.env` files and out of reach of AI agents, and gives them to the processes that need them.

## Where values live

**Store**:
The per-user folder on one machine that holds every project's vaults and the wrapped master key.
_Avoid_: keystore, secrets folder

**Vault**:
The encrypted values of one profile of one project, inside the store.
_Avoid_: secrets file

**Master key**:
The one random key per store that encrypts every vault. It is unlocked at most once per command.
_Avoid_: password, passphrase (a passphrase can protect the master key; it isn't the key)

**Key storage**:
Where the master key is kept: the OS keychain, or a file wrapped with a passphrase where no keychain persists (WSL, headless Linux).
_Avoid_: backend in user-facing text

**Profile**:
A named set of values for the same declared variables, such as `ontwikkel` or `acceptatie`. A profile can extend another and inherit its values.
_Avoid_: environment, stage (both get confused with `NODE_ENV`)

**Active profile**:
The profile one invocation uses, chosen by flag, then `ARCA_PROFILE`, then `arca use`, then the project's default.

**envFiles**:
The `.env` files a profile lists in `arca.json`. arca loads them itself, beneath stored values and the shell.

## Variables

**Declared variable**:
A name listed in `arca.json`, marked as required or optional and as a secret or config.

**Secret**:
A declared variable that is sensitive. Its value belongs in a vault and is masked in output.
_Avoid_: credential, key

**Config**:
A declared variable that isn't sensitive, so it may stay in a `.env` file.

**Variable sources**:
For one profile, every place a variable's value is found, in precedence order: vault, shell, envFiles, then the `.env` files a framework loads itself.

**Missing**:
A required variable with no source at all.
_Avoid_: unset (that's an optional variable with no source)

**Not stored**:
A required secret with no value in the active profile's vault or the vaults of the profiles it extends, even if the shell or a file provides it.

## Runs

**Run**:
One process started with a profile's values and with its output masked, either by `arca run` or by the register loader.

**Run plan**:
The decision for one run: run unchanged, refuse, run without a vault, or inject values and mask them.

**Nested run**:
A run started inside a run of the same project. For the same profile it changes nothing. For another profile it replaces the outer run's values.

**Wrapped script**:
A package.json script that starts `arca run`. Only a wrapped script can be a verified script.

**Verified script**:
A wrapped script that started this run, checked against package.json: the run's command is the one written after `arca run` in it. Agents only get values through one.

**Register loader**:
The in-process way to start a run, for processes that don't start through a package script, such as IDE test runners and debuggers.
_Avoid_: preload, hook
