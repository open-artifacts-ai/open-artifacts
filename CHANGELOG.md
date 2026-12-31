# Changelog

## [0.707.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.706.0...v0.707.0) (2026-12-31)


### Features

* **admin:** add hosted support-access grants, read-only impersonation, and metadata telemetry behind admin.support_access ([#5910](https://github.com/open-artifacts-ai/open-artifacts/issues/5910)) ([6bfb357](https://github.com/open-artifacts-ai/open-artifacts/commit/6bfb357a457be42db6bebcf8d36f8f7a03f4d266))
* **ai,connectors:** support personal connector elicitations and write approvals in Library thread ([#6139](https://github.com/open-artifacts-ai/open-artifacts/issues/6139)) ([#6167](https://github.com/open-artifacts-ai/open-artifacts/issues/6167)) ([4074e17](https://github.com/open-artifacts-ai/open-artifacts/commit/4074e17f9a95e22e1b297b2703196d08197f48d8))
* **ai,library:** attach images in Library @Assistant composer ([#6022](https://github.com/open-artifacts-ai/open-artifacts/issues/6022)) ([#6034](https://github.com/open-artifacts-ai/open-artifacts/issues/6034)) ([a628a23](https://github.com/open-artifacts-ai/open-artifacts/commit/a628a23e4e8e48be9d6678449667494a7fc47fc2))
* **ai,library:** persistent single-thread Library @Assistant server, auto-compaction & leak safeguard ([#5948](https://github.com/open-artifacts-ai/open-artifacts/issues/5948) Slice 1) ([#5967](https://github.com/open-artifacts-ai/open-artifacts/issues/5967)) ([5da642a](https://github.com/open-artifacts-ai/open-artifacts/commit/5da642a4acddd6b3cfc632b9eeb04ef08d279411))
* **ai,library:** persistent single-thread Library @Assistant UI & Settings erase ([#5948](https://github.com/open-artifacts-ai/open-artifacts/issues/5948) Slice 2) ([#5994](https://github.com/open-artifacts-ai/open-artifacts/issues/5994)) ([97bc2a2](https://github.com/open-artifacts-ai/open-artifacts/commit/97bc2a257c61cd4e0995edc1b6be04799caf467c))
* **ai,mcp:** unified 32 KB windowed get_artifact, raw-default find, and DO SQLite turn scratchpad ([#5664](https://github.com/open-artifacts-ai/open-artifacts/issues/5664) Slices 2A+2B) ([#5682](https://github.com/open-artifacts-ai/open-artifacts/issues/5682)) ([6ce5db0](https://github.com/open-artifacts-ai/open-artifacts/commit/6ce5db094c4b42d9dd3a0745fbe5cd1ed35fc382))
* **ai:** accept five pictures in a Library message ([#6078](https://github.com/open-artifacts-ai/open-artifacts/issues/6078) server) ([#6093](https://github.com/open-artifacts-ai/open-artifacts/issues/6093)) ([1a870ab](https://github.com/open-artifacts-ai/open-artifacts/commit/1a870ab6cc0afc8ffee8d78dfac6944c6aac9a3b))
* **ai:** add BYOK settings and composer UX behind ai.byok ([#5711](https://github.com/open-artifacts-ai/open-artifacts/issues/5711)) ([#5746](https://github.com/open-artifacts-ai/open-artifacts/issues/5746)) ([3e3d0e6](https://github.com/open-artifacts-ai/open-artifacts/commit/3e3d0e63b766b50ce3a6485373214636dafe05a2))
* **ai:** assign prepaid shares once from an owner session ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5587](https://github.com/open-artifacts-ai/open-artifacts/issues/5587)) ([cf276de](https://github.com/open-artifacts-ai/open-artifacts/commit/cf276de00402467f170edc6eeff390e04e745a46))
* **ai:** bind a private record removal to an exact owner decision ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5530](https://github.com/open-artifacts-ai/open-artifacts/issues/5530)) ([1a389b0](https://github.com/open-artifacts-ai/open-artifacts/commit/1a389b0441ba9cbdacf7329482f60ded31423c88))
* **ai:** bind access approvals to atomic one-use receipts ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5556](https://github.com/open-artifacts-ai/open-artifacts/issues/5556)) ([8a53c75](https://github.com/open-artifacts-ai/open-artifacts/commit/8a53c753b323ec5e0b92afe9afa6781334467500))
* **ai:** bind native Design label undo to one exact owner approval ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5523](https://github.com/open-artifacts-ai/open-artifacts/issues/5523)) ([45ec7ef](https://github.com/open-artifacts-ai/open-artifacts/commit/45ec7efd9ae826df8e2ab3b2f8eff23355134d45))
* **ai:** bind own-thread comment corrections to an observed revision ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5501](https://github.com/open-artifacts-ai/open-artifacts/issues/5501)) ([45c6d13](https://github.com/open-artifacts-ai/open-artifacts/commit/45c6d133d24c4f7a73fd560e1baaf724e259878f))
* **ai:** bind read-only access previews to a single page and audience ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5553](https://github.com/open-artifacts-ai/open-artifacts/issues/5553)) ([01f4b72](https://github.com/open-artifacts-ai/open-artifacts/commit/01f4b723797231a358d1de497f66df7558bcf58e))
* **ai:** bind version restores to a one-use private owner decision ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5514](https://github.com/open-artifacts-ai/open-artifacts/issues/5514)) ([2b642b4](https://github.com/open-artifacts-ai/open-artifacts/commit/2b642b43572b3c01c54b272aea114a7847d8a36f))
* **ai:** bind watch limits and single-watch stops to private owner decisions ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5561](https://github.com/open-artifacts-ai/open-artifacts/issues/5561)) ([9e2a198](https://github.com/open-artifacts-ai/open-artifacts/commit/9e2a19887c0d5bfd6eb4a9f8725e6d7044b1d909))
* **ai:** derive an exact Design label undo preview from the native receipt ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5516](https://github.com/open-artifacts-ai/open-artifacts/issues/5516)) ([dd36865](https://github.com/open-artifacts-ai/open-artifacts/commit/dd36865aaa27cd5acf9f2ebd1190ad3f4fa28ac8))
* **ai:** distinguish withdrawing an Ask from removing one placement in Inbox ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5533](https://github.com/open-artifacts-ai/open-artifacts/issues/5533)) ([cc21f50](https://github.com/open-artifacts-ai/open-artifacts/commit/cc21f50780c68d9867dbf0f57537f530654d2057))
* **ai:** explain missed background work privately in Inbox and For You ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5608](https://github.com/open-artifacts-ai/open-artifacts/issues/5608)) ([e4f95f3](https://github.com/open-artifacts-ai/open-artifacts/commit/e4f95f306162576b67cd7b76baa8aaf8a1540edc))
* **ai:** expose scoped bus status through the shared catalog ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5504](https://github.com/open-artifacts-ai/open-artifacts/issues/5504)) ([fd4cdb2](https://github.com/open-artifacts-ai/open-artifacts/commit/fd4cdb2bb50774ff55708489c84fd82c6d636d11))
* **ai:** expose three permission-filtered Knowledge Graph reads to Assistant ([#5772](https://github.com/open-artifacts-ai/open-artifacts/issues/5772)) ([095c39b](https://github.com/open-artifacts-ai/open-artifacts/commit/095c39bc26f61078976c01c4a78e0be9ef89ede2))
* **ai:** guard private record creation with a same-turn read ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5512](https://github.com/open-artifacts-ai/open-artifacts/issues/5512)) ([3a068d1](https://github.com/open-artifacts-ai/open-artifacts/commit/3a068d1d0383bcd29ad6d9ded12f388ca85321b1))
* **ai:** isolate per-member monthly and assigned prepaid credits ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5583](https://github.com/open-artifacts-ai/open-artifacts/issues/5583)) ([7976216](https://github.com/open-artifacts-ai/open-artifacts/commit/79762160886907cf06df796836cdf2b062a4c8e3))
* **ai:** preserve prompts and show private member credits in Ask and Draft ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5599](https://github.com/open-artifacts-ai/open-artifacts/issues/5599)) ([e28cb43](https://github.com/open-artifacts-ai/open-artifacts/commit/e28cb4316fd23a8fd1599ebe616cf062805116bc))
* **ai:** require a bound decision before withdrawing an Ask or removing a placement ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5532](https://github.com/open-artifacts-ai/open-artifacts/issues/5532)) ([41332a0](https://github.com/open-artifacts-ai/open-artifacts/commit/41332a070c7521ba57f40647c108bb0377e90883))
* **ai:** require a private owner decision before changing access ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5557](https://github.com/open-artifacts-ai/open-artifacts/issues/5557)) ([2ab06df](https://github.com/open-artifacts-ai/open-artifacts/commit/2ab06df35c1ad5c86e880697bc814f239bf8f6a0))
* **ai:** require a private owner preview for page and folder moves ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5534](https://github.com/open-artifacts-ai/open-artifacts/issues/5534)) ([2664277](https://github.com/open-artifacts-ai/open-artifacts/commit/266427732cc342fcb9fe8479745fc5c47c72ee6b))
* **ai:** require a separate owner decision for Trash and Restore ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5551](https://github.com/open-artifacts-ai/open-artifacts/issues/5551)) ([ff9c8ab](https://github.com/open-artifacts-ai/open-artifacts/commit/ff9c8ab20038b943ceca4899d88bb9114f3f6e1f))
* **ai:** require distinct owner decisions for signing and withdrawal ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5546](https://github.com/open-artifacts-ai/open-artifacts/issues/5546)) ([5c4e10c](https://github.com/open-artifacts-ai/open-artifacts/commit/5c4e10c25128c0641893a1e28f55ce62f5704193))
* **ai:** require one owner decision per private page link change ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5540](https://github.com/open-artifacts-ai/open-artifacts/issues/5540)) ([ce4a897](https://github.com/open-artifacts-ai/open-artifacts/commit/ce4a8979266f6e5740462e203287e8931c557265))
* **ai:** reserve wall-clock and work budget for no-tools finish pass with deterministic fallback ([#5664](https://github.com/open-artifacts-ai/open-artifacts/issues/5664) Slice 3) ([#5686](https://github.com/open-artifacts-ai/open-artifacts/issues/5686)) ([91b7f15](https://github.com/open-artifacts-ai/open-artifacts/commit/91b7f159ce8e088933790a25b7ddefde4654b895))
* **ai:** restrict historical continuation reasons to the recipient’s Inbox ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5607](https://github.com/open-artifacts-ai/open-artifacts/issues/5607)) ([1595b2d](https://github.com/open-artifacts-ai/open-artifacts/commit/1595b2dee5a2053e31bc4039e5807c6df0aaba93))
* **ai:** review every Design label before one-use undo in Inbox ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5528](https://github.com/open-artifacts-ai/open-artifacts/issues/5528)) ([37e7110](https://github.com/open-artifacts-ai/open-artifacts/commit/37e711047f73bb061979c23733085790cf5468e9))
* **ai:** review one Trash or Restore action with the real deadline in Inbox ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5552](https://github.com/open-artifacts-ai/open-artifacts/issues/5552)) ([81714e8](https://github.com/open-artifacts-ai/open-artifacts/commit/81714e8353657fdf4dd61e58bb1b27075a13e284))
* **ai:** review one watch in Inbox and recover lost answers by request ID ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5564](https://github.com/open-artifacts-ai/open-artifacts/issues/5564)) ([a0e91d5](https://github.com/open-artifacts-ai/open-artifacts/commit/a0e91d592411ae11037267798fc19a2914913866))
* **ai:** review prepaid credit assignments in Plan and billing ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5594](https://github.com/open-artifacts-ai/open-artifacts/issues/5594)) ([a5bc0b8](https://github.com/open-artifacts-ai/open-artifacts/commit/a5bc0b8270cd7b669a402bd1b79d5b48b7e27bde))
* **ai:** review private page links and label changes in Inbox ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5543](https://github.com/open-artifacts-ai/open-artifacts/issues/5543)) ([93e197c](https://github.com/open-artifacts-ai/open-artifacts/commit/93e197c1fb45a95c7c35dfa15161723b46542a9f))
* **ai:** review teammate roles and page visibility in private Inbox ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5558](https://github.com/open-artifacts-ai/open-artifacts/issues/5558)) ([109d295](https://github.com/open-artifacts-ai/open-artifacts/commit/109d29554b585ec8e3590ee3b2f1e5861d230f2a))
* **ai:** route @Assistant turns through workspace BYOK keys with opt-in fallback ([#5711](https://github.com/open-artifacts-ai/open-artifacts/issues/5711)) ([#5743](https://github.com/open-artifacts-ai/open-artifacts/issues/5743)) ([407e72a](https://github.com/open-artifacts-ai/open-artifacts/commit/407e72abbd3d8f3a79876c1537f5af11a73505eb))
* **ai:** route bus role proposals to the owner without exposing a confirmation link ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5529](https://github.com/open-artifacts-ai/open-artifacts/issues/5529)) ([903c85e](https://github.com/open-artifacts-ai/open-artifacts/commit/903c85ef3f046efe1e243cf43cb0955c4ab082d1))
* **ai:** route private version reviews to the owner’s Inbox ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5515](https://github.com/open-artifacts-ai/open-artifacts/issues/5515)) ([f26691b](https://github.com/open-artifacts-ai/open-artifacts/commit/f26691b93e15e388e51c59f4a21c9a73ac1e932c))
* **ai:** route verified comments and ordinary Asks through MCP ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5476](https://github.com/open-artifacts-ai/open-artifacts/issues/5476)) ([6a97a68](https://github.com/open-artifacts-ai/open-artifacts/commit/6a97a688d7547dbfd6faef0afb5d47a0bc8be872))
* **ai:** send private comment credit denials only to the requesting member ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5600](https://github.com/open-artifacts-ai/open-artifacts/issues/5600)) ([8424261](https://github.com/open-artifacts-ai/open-artifacts/commit/84242610e1969706402119ae050451d96bdbea7f))
* **ai:** show each member their private Assistant allowance ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5596](https://github.com/open-artifacts-ai/open-artifacts/issues/5596)) ([d352e4b](https://github.com/open-artifacts-ai/open-artifacts/commit/d352e4bbf2ef628a9e639352de6dc24584792608))
* **ai:** show each typed field before one-use record deletion in Inbox ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5531](https://github.com/open-artifacts-ai/open-artifacts/issues/5531)) ([0c6dfef](https://github.com/open-artifacts-ai/open-artifacts/commit/0c6dfef2f4c7c72ef533592f04044c402f7aa525))
* **ai:** show every signer before private Inbox approval ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5547](https://github.com/open-artifacts-ai/open-artifacts/issues/5547)) ([b084473](https://github.com/open-artifacts-ai/open-artifacts/commit/b08447350acc5dc4816680da913330e167423bd7))
* **ai:** show exact personal credits in the comment mention menu ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5601](https://github.com/open-artifacts-ai/open-artifacts/issues/5601)) ([5287d13](https://github.com/open-artifacts-ai/open-artifacts/commit/5287d13981504a831177952f9bc02510c89b160d))
* **ai:** show only personal credit availability and keep shared errors private ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5590](https://github.com/open-artifacts-ai/open-artifacts/issues/5590)) ([7b61e66](https://github.com/open-artifacts-ai/open-artifacts/commit/7b61e66ae381e8d07d5d0bd99ddeeec4cebc5d3f))
* **ai:** show the private denial only below the matching comment reply ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5603](https://github.com/open-artifacts-ai/open-artifacts/issues/5603)) ([2907ce7](https://github.com/open-artifacts-ai/open-artifacts/commit/2907ce72000811f30b4e7ca3c38785211221db8e))
* **ai:** snapshot private signing requests for owner review ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5545](https://github.com/open-artifacts-ai/open-artifacts/issues/5545)) ([f90e470](https://github.com/open-artifacts-ai/open-artifacts/commit/f90e470ca93755ef7c337e4da00325566af9cf6d))
* **ai:** stage private Memory suggestions through the shared review tool ([#5654](https://github.com/open-artifacts-ai/open-artifacts/issues/5654)) ([332f02a](https://github.com/open-artifacts-ai/open-artifacts/commit/332f02a78fefb89e366e6aa67d390dfa5f857ac9))
* **ai:** store a workspace's own model key, with its API and turn guards ([#5711](https://github.com/open-artifacts-ai/open-artifacts/issues/5711)) ([#5735](https://github.com/open-artifacts-ai/open-artifacts/issues/5735)) ([7eba750](https://github.com/open-artifacts-ai/open-artifacts/commit/7eba7507a38123833c95571fbf9b9bf15dee702e))
* **ai:** store per-member credit limits and preserve existing balances ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5582](https://github.com/open-artifacts-ai/open-artifacts/issues/5582)) ([cfd637d](https://github.com/open-artifacts-ai/open-artifacts/commit/cfd637de21d3aa653d7a594c77ea5d58b2dd91d2))
* **ai:** unify @Assistant turn accounting and split context/work budgets ([#5664](https://github.com/open-artifacts-ai/open-artifacts/issues/5664) Slice 1) ([#5672](https://github.com/open-artifacts-ai/open-artifacts/issues/5672)) ([0642b36](https://github.com/open-artifacts-ai/open-artifacts/commit/0642b36ca88d972b2316f154d3cb0d79abf04e4d))
* **ai:** unlock hosted Assistant frontier models behind ai.frontier_models (Refs [#6142](https://github.com/open-artifacts-ai/open-artifacts/issues/6142)) ([#6144](https://github.com/open-artifacts-ai/open-artifacts/issues/6144)) ([e0adf6c](https://github.com/open-artifacts-ai/open-artifacts/commit/e0adf6cd1520fcbef6ee5aa990f6b8cab4d28f8a))
* **ai:** validate private watch review sources and single-watch stops ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5560](https://github.com/open-artifacts-ai/open-artifacts/issues/5560)) ([124c0ff](https://github.com/open-artifacts-ai/open-artifacts/commit/124c0ff90eed22c50b2bdd9bb57cbcf87bff6258))
* **assistant:** add per-member assistant handle and avatar backend ([#6108](https://github.com/open-artifacts-ai/open-artifacts/issues/6108) Slice 1) ([#6111](https://github.com/open-artifacts-ai/open-artifacts/issues/6111)) ([26e0739](https://github.com/open-artifacts-ai/open-artifacts/commit/26e0739bb298d579d1d0a8dd82580bd360a49fe0))
* **assistant:** add per-member Assistant handle and avatar UI ([#6108](https://github.com/open-artifacts-ai/open-artifacts/issues/6108)) ([#6121](https://github.com/open-artifacts-ai/open-artifacts/issues/6121)) ([c0d87f3](https://github.com/open-artifacts-ai/open-artifacts/commit/c0d87f30c97534ad952d1659648c4fdd69119508))
* **auth:** add hosted auth-broker transport for GitHub, Microsoft, and Apple sign-in ([#3087](https://github.com/open-artifacts-ai/open-artifacts/issues/3087)) ([#6072](https://github.com/open-artifacts-ai/open-artifacts/issues/6072)) ([2413935](https://github.com/open-artifacts-ai/open-artifacts/commit/2413935c85dcbba139963fab9052fa25cd149aac))
* **auth:** add opt-in directory reviewer sandbox sign-in and workspace seeder ([#5661](https://github.com/open-artifacts-ai/open-artifacts/issues/5661)) ([#5882](https://github.com/open-artifacts-ai/open-artifacts/issues/5882)) ([1fbcfeb](https://github.com/open-artifacts-ai/open-artifacts/commit/1fbcfeb997e78f690095e2441c9d29f130823a6b))
* **auth:** add v10 named invite and full no-access screens behind auth.v10_screens ([#5958](https://github.com/open-artifacts-ai/open-artifacts/issues/5958)) ([#5992](https://github.com/open-artifacts-ai/open-artifacts/issues/5992)) ([b912868](https://github.com/open-artifacts-ai/open-artifacts/commit/b9128683070f196de62f5251fe0f3db228beab95))
* **auth:** allow guests with Editor access to edit on self-hosted installs ([#5619](https://github.com/open-artifacts-ai/open-artifacts/issues/5619)) ([#5623](https://github.com/open-artifacts-ai/open-artifacts/issues/5623)) ([c9a745e](https://github.com/open-artifacts-ai/open-artifacts/commit/c9a745e633ee57e21ffcce39c599460413fabe39))
* **auth:** fine-grained PAT scopes behind auth.scoped_pats ([#5782](https://github.com/open-artifacts-ai/open-artifacts/issues/5782)) ([#5856](https://github.com/open-artifacts-ai/open-artifacts/issues/5856)) ([543c8a1](https://github.com/open-artifacts-ai/open-artifacts/commit/543c8a160ab4c07ec445683235a0993be415570d))
* **auth:** restyle SignIn, CodeSignIn, and auth routes to v10 Landing refresh ([#5959](https://github.com/open-artifacts-ai/open-artifacts/issues/5959)) ([#5962](https://github.com/open-artifacts-ai/open-artifacts/issues/5962)) ([9de84dc](https://github.com/open-artifacts-ai/open-artifacts/commit/9de84dc9c3d91a2524819f83afa86c775332fa7c))
* **billing:** dynamic grandfathered subscription pricing display and bound checkout quotes ([#5702](https://github.com/open-artifacts-ai/open-artifacts/issues/5702)) ([#5721](https://github.com/open-artifacts-ai/open-artifacts/issues/5721)) ([fb23620](https://github.com/open-artifacts-ai/open-artifacts/commit/fb2362076e6671c9657ed48665f4311779d31bdb))
* **bus,connectors:** support the standalone Kimi Code CLI ([#5637](https://github.com/open-artifacts-ai/open-artifacts/issues/5637)) ([1ee84c1](https://github.com/open-artifacts-ai/open-artifacts/commit/1ee84c14ebb531b98c4d356760d75aac69707a0c))
* **bus:** attribute subagent calls to the parent through a daemon-verified binding ([#5932](https://github.com/open-artifacts-ai/open-artifacts/issues/5932)) ([9aa34fb](https://github.com/open-artifacts-ai/open-artifacts/commit/9aa34fb890f58b859c39906946d5a5e09d187e9c))
* **bus:** daemon confirm for every native kind's away rows ([#3661](https://github.com/open-artifacts-ai/open-artifacts/issues/3661)) ([#5929](https://github.com/open-artifacts-ai/open-artifacts/issues/5929)) ([f6e215a](https://github.com/open-artifacts-ai/open-artifacts/commit/f6e215ac8f47576c386152f9a581a07b96f8808f))
* **bus:** harness-driven automatic working/idle turn hooks and staleness TTL ([#4179](https://github.com/open-artifacts-ai/open-artifacts/issues/4179) Slice 1) ([#5946](https://github.com/open-artifacts-ai/open-artifacts/issues/5946)) ([5fe1746](https://github.com/open-artifacts-ai/open-artifacts/commit/5fe1746b1a1c50919832f474907ee7bbbf1045a6))
* **capture:** [#5726](https://github.com/open-artifacts-ai/open-artifacts/issues/5726) Slice 1 browser clipper core, MV3 manifest & Desktop Cmd+Shift+O IPC ([#5760](https://github.com/open-artifacts-ai/open-artifacts/issues/5760)) ([d8e2b15](https://github.com/open-artifacts-ai/open-artifacts/commit/d8e2b155fd23e22289bd4bde8d72584e6e129584))
* **capture:** [#5726](https://github.com/open-artifacts-ai/open-artifacts/issues/5726) Slice 2 browser extension popup and Desktop quick-capture UI ([#5812](https://github.com/open-artifacts-ai/open-artifacts/issues/5812)) ([aac6b48](https://github.com/open-artifacts-ai/open-artifacts/commit/aac6b480662907086a65ad4bb6e98ed89b97cce3))
* **capture:** Email-to-Artifact Slice 1 backend, MIME parser & rotatable address behind capture.email ([#5725](https://github.com/open-artifacts-ai/open-artifacts/issues/5725)) ([#5756](https://github.com/open-artifacts-ai/open-artifacts/issues/5756)) ([74b2f05](https://github.com/open-artifacts-ai/open-artifacts/commit/74b2f05a68863a98511e7ecc2d12cc6a687e6f17))
* **capture:** Email-to-Artifact Slice 2 Settings UI behind capture.email ([#5725](https://github.com/open-artifacts-ai/open-artifacts/issues/5725)) ([#5813](https://github.com/open-artifacts-ai/open-artifacts/issues/5813)) ([9900fab](https://github.com/open-artifacts-ai/open-artifacts/commit/9900fabdde22704c26221578de3d8d6e45a732fb))
* **capture:** URL Quick Capture (+ New -&gt; From URL and Cmd+K) behind capture.url ([#5722](https://github.com/open-artifacts-ai/open-artifacts/issues/5722)) ([#5853](https://github.com/open-artifacts-ai/open-artifacts/issues/5853)) ([12a0b7a](https://github.com/open-artifacts-ai/open-artifacts/commit/12a0b7a022555cabfbd4eda56273279c7918dd18))
* **capture:** zero-bot meeting transcript capture behind capture.meetings ([#5723](https://github.com/open-artifacts-ai/open-artifacts/issues/5723)) ([#5854](https://github.com/open-artifacts-ai/open-artifacts/issues/5854)) ([b091dc9](https://github.com/open-artifacts-ai/open-artifacts/commit/b091dc92a891171d03d54a4dda4648427f3ca015))
* **chrome-extension:** harden MV3 extension, official brand icons, CI pipeline & Chromium E2E ([#5861](https://github.com/open-artifacts-ai/open-artifacts/issues/5861)) ([c8f6ac0](https://github.com/open-artifacts-ai/open-artifacts/commit/c8f6ac086b83bb6df1722f4b9a11b2a91c6a8558))
* **ci:** add the public contract verdict gate in observation mode ([#5626](https://github.com/open-artifacts-ai/open-artifacts/issues/5626)) ([013f7b6](https://github.com/open-artifacts-ai/open-artifacts/commit/013f7b6cd28ab0e5f2f49eaede23c08fcb52c635))
* **comments,render:** full GFM tables, lists, strikethrough, and alerts ([#6118](https://github.com/open-artifacts-ai/open-artifacts/issues/6118)) ([#6124](https://github.com/open-artifacts-ai/open-artifacts/issues/6124)) ([3479e3a](https://github.com/open-artifacts-ai/open-artifacts/commit/3479e3ad22d938db8626640d59e9875809a694bd))
* **comments:** freehand drawing anchors backend, schema & authz ([#1468](https://github.com/open-artifacts-ai/open-artifacts/issues/1468) Slice 1) ([#5889](https://github.com/open-artifacts-ai/open-artifacts/issues/5889)) ([9384a1a](https://github.com/open-artifacts-ai/open-artifacts/commit/9384a1ad5de78c7a69d2665f1bff2e72e1df189d))
* **comments:** REST API & authz for human asks behind asks.human_create (Slice 1, Refs [#2666](https://github.com/open-artifacts-ai/open-artifacts/issues/2666)) ([#5892](https://github.com/open-artifacts-ai/open-artifacts/issues/5892)) ([64f151c](https://github.com/open-artifacts-ai/open-artifacts/commit/64f151cce8f77a1a47d8f29d11c3b20098d7b373))
* **connectors,bus:** add first-class support for Orca.dev ([#5970](https://github.com/open-artifacts-ai/open-artifacts/issues/5970)) ([#5978](https://github.com/open-artifacts-ai/open-artifacts/issues/5978)) ([63c0a00](https://github.com/open-artifacts-ai/open-artifacts/commit/63c0a001cb5680b17560ca9383229deae711f9ff))
* **connectors:** add Google Drive, Gmail, and Google Calendar presets (Refs [#6066](https://github.com/open-artifacts-ai/open-artifacts/issues/6066)) ([#6069](https://github.com/open-artifacts-ai/open-artifacts/issues/6069)) ([37b67a0](https://github.com/open-artifacts-ai/open-artifacts/commit/37b67a0e629af70bd13fc87964577685b642757e))
* **connectors:** local stdio MCP Desktop helper relay behind ai.local_stdio_connectors ([#5900](https://github.com/open-artifacts-ai/open-artifacts/issues/5900)) ([bca18a7](https://github.com/open-artifacts-ai/open-artifacts/commit/bca18a7bc8bdf1c4d02ae46f9ec7679559904d2c))
* **dashboard:** [#5643](https://github.com/open-artifacts-ai/open-artifacts/issues/5643) Slice 3B transcript-only Memory review UI ([#5765](https://github.com/open-artifacts-ai/open-artifacts/issues/5765)) ([845f387](https://github.com/open-artifacts-ai/open-artifacts/commit/845f3879a515a7d76715821bebc0739f869b20d8))
* **dashboard:** [#5718](https://github.com/open-artifacts-ai/open-artifacts/issues/5718) Slice 2 Knowledge Graph Viewer UI & Entity Timeline ([#5771](https://github.com/open-artifacts-ai/open-artifacts/issues/5771)) ([ff723a2](https://github.com/open-artifacts-ai/open-artifacts/commit/ff723a2557ee051b1704645280950e602969a4c4))
* **dashboard:** align [#5643](https://github.com/open-artifacts-ai/open-artifacts/issues/5643) memory import & review UI to DoR v16 ([#5871](https://github.com/open-artifacts-ai/open-artifacts/issues/5871)) ([6a78d43](https://github.com/open-artifacts-ai/open-artifacts/commit/6a78d43d7957cfe5f6536ed95d78e735438075f7))
* **dashboard:** consolidate duplicate Roles tables on Agents &gt; Roles ([#5784](https://github.com/open-artifacts-ai/open-artifacts/issues/5784)) ([#5838](https://github.com/open-artifacts-ai/open-artifacts/issues/5838)) ([f7c1bf9](https://github.com/open-artifacts-ai/open-artifacts/commit/f7c1bf946d59438bb32744368578d056d109022c))
* **dashboard:** offer the Chrome extension in Save from URL, Settings, + New and ⌘K ([#6011](https://github.com/open-artifacts-ai/open-artifacts/issues/6011)) ([#6014](https://github.com/open-artifacts-ai/open-artifacts/issues/6014)) ([bc1ac6f](https://github.com/open-artifacts-ai/open-artifacts/commit/bc1ac6f49ed479464dd7d168ff1e620e3c7580ab))
* **dashboard:** silently auto-reload stale tabs behind dashboard.auto_reload ([#5739](https://github.com/open-artifacts-ai/open-artifacts/issues/5739)) ([#5754](https://github.com/open-artifacts-ai/open-artifacts/issues/5754)) ([24dfdaa](https://github.com/open-artifacts-ai/open-artifacts/commit/24dfdaa918e3ee0e7a90e9309752a5adfacf816b))
* **dashboard:** sticky morphing top bar for Library & Folders behind dashboard.sticky_top_bar ([#4812](https://github.com/open-artifacts-ai/open-artifacts/issues/4812) Slice 1) ([#5982](https://github.com/open-artifacts-ai/open-artifacts/issues/5982)) ([118d27d](https://github.com/open-artifacts-ai/open-artifacts/commit/118d27dee4408fa4aa8850fb64618483affcae63))
* **dashboard:** sticky morphing top bar for remaining screens & desktop shell ([#4812](https://github.com/open-artifacts-ai/open-artifacts/issues/4812) Slice 2) ([#6039](https://github.com/open-artifacts-ai/open-artifacts/issues/6039)) ([1cec464](https://github.com/open-artifacts-ai/open-artifacts/commit/1cec464f1169d0936bf1ac5e12a4b79dfaf06ae2))
* **desktop-rune:** Phase 1 native Rune shell alongside Electron ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5891](https://github.com/open-artifacts-ai/open-artifacts/issues/5891)) ([828aa59](https://github.com/open-artifacts-ai/open-artifacts/commit/828aa59aa3109f37508e5fc6d5aa094ca50d584c))
* **desktop-rune:** Phase 10 verified updater install, native notifications, and tray/find/menu wiring ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5965](https://github.com/open-artifacts-ai/open-artifacts/issues/5965)) ([6a41c6a](https://github.com/open-artifacts-ai/open-artifacts/commit/6a41c6a7d4d1ef6bc0fe0b4a7b3883802cb4a219))
* **desktop-rune:** Phase 11 cross-platform release packaging, update feeds & publish workflow ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5973](https://github.com/open-artifacts-ai/open-artifacts/issues/5973)) ([ab6cac2](https://github.com/open-artifacts-ai/open-artifacts/commit/ab6cac242b27d6ff681c19d2d0c2df3f8ab32567))
* **desktop-rune:** Phase 2 auth/keychain, bus sidecar, platform webview adapters, updater & Rust CI ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5905](https://github.com/open-artifacts-ai/open-artifacts/issues/5905)) ([4c1a497](https://github.com/open-artifacts-ai/open-artifacts/commit/4c1a497c5192353e5749271f88ccb3064f954b6c))
* **desktop-rune:** Phase 3 handoff onboarding, theme sync, single-instance IPC, native webview & cross-platform CI ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5915](https://github.com/open-artifacts-ai/open-artifacts/issues/5915)) ([bf0e330](https://github.com/open-artifacts-ai/open-artifacts/commit/bf0e33004014840be8d2010b998b0ca40016ada8))
* **desktop-rune:** Phase 4 memory import, stdio relay status and dogfood builds ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5926](https://github.com/open-artifacts-ai/open-artifacts/issues/5926)) ([94498a7](https://github.com/open-artifacts-ai/open-artifacts/commit/94498a792a9a6c70eab550aedcb6017e70a7ced4))
* **desktop-rune:** Phase 5 local folder sync engine and sandboxed presenter bridge ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5944](https://github.com/open-artifacts-ai/open-artifacts/issues/5944)) ([54bd761](https://github.com/open-artifacts-ai/open-artifacts/commit/54bd7613fceed9c7e7b18d5e5f61d9d7177e3848))
* **desktop-rune:** Phase 6 settings frame parity, off-thread HTTPS folder sync, and window.oaDesktop presenter bridge ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5950](https://github.com/open-artifacts-ai/open-artifacts/issues/5950)) ([e966bc6](https://github.com/open-artifacts-ai/open-artifacts/commit/e966bc69b27000be2f654d4910bfc08c782aa00e))
* **desktop-rune:** Phase 7 live filesystem watcher and bidirectional pull sync with conflict copies ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5954](https://github.com/open-artifacts-ai/open-artifacts/issues/5954)) ([0ac3919](https://github.com/open-artifacts-ai/open-artifacts/commit/0ac3919e1fc2820e29e09c20c7bee7755149ad6d))
* **desktop-rune:** Phase 8 background remote sync polling and doc/bundle pull parity ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5956](https://github.com/open-artifacts-ai/open-artifacts/issues/5956)) ([9dd9cf7](https://github.com/open-artifacts-ai/open-artifacts/commit/9dd9cf7fdf39f402e398a2a52d5fc3b2282c2803))
* **desktop-rune:** Phase 9 Settings Updates & Advanced tabs and Design parity polish ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5960](https://github.com/open-artifacts-ai/open-artifacts/issues/5960)) ([85b2644](https://github.com/open-artifacts-ai/open-artifacts/commit/85b2644ddb025e94a60c8f96ec95d201151f0ffa))
* **desktop,auth:** auto-redirect back to Desktop app after browser sign-in ([#6091](https://github.com/open-artifacts-ai/open-artifacts/issues/6091)) ([#6095](https://github.com/open-artifacts-ai/open-artifacts/issues/6095)) ([f264197](https://github.com/open-artifacts-ai/open-artifacts/commit/f264197afbc3644cec71223b380c67d9c3287a15))
* **desktop,ci:** publish Desktop releases under immutable v*-desktop tags ([#5701](https://github.com/open-artifacts-ai/open-artifacts/issues/5701)) ([#5835](https://github.com/open-artifacts-ai/open-artifacts/issues/5835)) ([80255d2](https://github.com/open-artifacts-ai/open-artifacts/commit/80255d2e9338d0b7a6feaae1e2c54fe4b41b657b))
* **desktop,infra:** add R2 downloads mirror uploader and multi-origin allowlists (Refs [#6052](https://github.com/open-artifacts-ai/open-artifacts/issues/6052)) ([#6054](https://github.com/open-artifacts-ai/open-artifacts/issues/6054)) ([3298134](https://github.com/open-artifacts-ai/open-artifacts/commit/32981346183ac36e8cf4baa40e1df1f4748715be))
* **desktop,landing:** allow unsigned desktop-stable preview release and honest /download/ UX ([#5701](https://github.com/open-artifacts-ai/open-artifacts/issues/5701)) ([#5727](https://github.com/open-artifacts-ai/open-artifacts/issues/5727)) ([a9c0883](https://github.com/open-artifacts-ai/open-artifacts/commit/a9c08835ed373b03ca6be00757c4714c117a2ee8))
* **desktop,landing:** switch Desktop downloads and updater feeds to Cloudflare R2 (Refs [#6052](https://github.com/open-artifacts-ai/open-artifacts/issues/6052)) ([#6063](https://github.com/open-artifacts-ai/open-artifacts/issues/6063)) ([e6f5437](https://github.com/open-artifacts-ai/open-artifacts/commit/e6f5437d12b156c5c653a66e6f6238b6375dfb86))
* **desktop,qa:** Tart macOS staging QA runner, Desktop staging signup override, and staging workspace reset ([#6065](https://github.com/open-artifacts-ai/open-artifacts/issues/6065)) ([#6068](https://github.com/open-artifacts-ai/open-artifacts/issues/6068)) ([c867740](https://github.com/open-artifacts-ai/open-artifacts/commit/c867740b7b5e591b8d5f60ee26373a32d47f7580))
* **desktop:** add 1-click local-scan and memory import UI (Refs [#5643](https://github.com/open-artifacts-ai/open-artifacts/issues/5643)) ([#5884](https://github.com/open-artifacts-ai/open-artifacts/issues/5884)) ([0a54570](https://github.com/open-artifacts-ai/open-artifacts/commit/0a5457087461294a7d03288a0fe08348583183b6))
* **desktop:** add Desktop Settings Appearance picker, sync & finish [#4657](https://github.com/open-artifacts-ai/open-artifacts/issues/4657)/[#4778](https://github.com/open-artifacts-ai/open-artifacts/issues/4778)/[#5310](https://github.com/open-artifacts-ai/open-artifacts/issues/5310) parity ([#5888](https://github.com/open-artifacts-ai/open-artifacts/issues/5888)) ([8f8ab70](https://github.com/open-artifacts-ai/open-artifacts/commit/8f8ab7033f8eb0a8b7e77290bfc88c873494854a))
* **desktop:** branded macOS .dmg installer window layout ([#6099](https://github.com/open-artifacts-ai/open-artifacts/issues/6099)) ([#6120](https://github.com/open-artifacts-ai/open-artifacts/issues/6120)) ([e65c7c0](https://github.com/open-artifacts-ai/open-artifacts/commit/e65c7c096f97c4a595ee59557fb3a845c0849ffb))
* **desktop:** multi-instance core isolation, IPC, sync bindings & tray model (Refs [#4283](https://github.com/open-artifacts-ai/open-artifacts/issues/4283)) ([#5811](https://github.com/open-artifacts-ai/open-artifacts/issues/5811)) ([13c135a](https://github.com/open-artifacts-ai/open-artifacts/commit/13c135ab094425f64342a7df53992927bd93a615))
* **desktop:** multi-instance switcher, Settings, dialogs & tray UI (Refs [#4283](https://github.com/open-artifacts-ai/open-artifacts/issues/4283)) ([#5855](https://github.com/open-artifacts-ai/open-artifacts/issues/5855)) ([109adb8](https://github.com/open-artifacts-ai/open-artifacts/commit/109adb82a6c89fa1678721cf52ddd4fac5441bd2))
* **distribution:** add reproducible Agent Plugin ZIP builder, Claude plugin manifest & MCP D1 polish ([#5661](https://github.com/open-artifacts-ai/open-artifacts/issues/5661)) ([#5872](https://github.com/open-artifacts-ai/open-artifacts/issues/5872)) ([511d492](https://github.com/open-artifacts-ai/open-artifacts/commit/511d4921996bb8d514e9e229722d397952d3554b))
* **doc-schema:** add full GFM and table schema + lossless Markdown round-trip (Slice 1, [#6117](https://github.com/open-artifacts-ai/open-artifacts/issues/6117)) ([#6123](https://github.com/open-artifacts-ai/open-artifacts/issues/6123)) ([bba34dc](https://github.com/open-artifacts-ai/open-artifacts/commit/bba34dca019d8e72142070501dc13736f89d8145))
* **docs:** consolidate Doc image Alt and Caption into a single Caption field ([#6166](https://github.com/open-artifacts-ai/open-artifacts/issues/6166)) ([#6184](https://github.com/open-artifacts-ai/open-artifacts/issues/6184)) ([7783b55](https://github.com/open-artifacts-ai/open-artifacts/commit/7783b55c58e4e0a01c455edd03812b594abfeee7))
* **docs:** editable tables and full GFM editor UI (Slice 2, [#6117](https://github.com/open-artifacts-ai/open-artifacts/issues/6117)) ([#6128](https://github.com/open-artifacts-ai/open-artifacts/issues/6128)) ([2bf396f](https://github.com/open-artifacts-ai/open-artifacts/commit/2bf396f891ea73fe00dacfcb48cdf68cde4cf1c8))
* **docs:** full white light-mode canvas and surface contrast polish ([#6129](https://github.com/open-artifacts-ai/open-artifacts/issues/6129)) ([#6137](https://github.com/open-artifacts-ai/open-artifacts/issues/6137)) ([24d7a6a](https://github.com/open-artifacts-ai/open-artifacts/commit/24d7a6a2e92d2458a218e34d6a4f836f51d72961))
* **docs:** preserve Markdown images and YAML frontmatter on Doc import ([#6161](https://github.com/open-artifacts-ai/open-artifacts/issues/6161)) ([#6168](https://github.com/open-artifacts-ai/open-artifacts/issues/6168)) ([00a65fb](https://github.com/open-artifacts-ai/open-artifacts/commit/00a65fbd514063951ce5f9e462815aca7ed465b8))
* **docs:** syntax highlighting, Copy button, and toolbar insertion for fenced code blocks ([#6159](https://github.com/open-artifacts-ai/open-artifacts/issues/6159)) ([#6169](https://github.com/open-artifacts-ai/open-artifacts/issues/6169)) ([092897e](https://github.com/open-artifacts-ai/open-artifacts/commit/092897e48284b5102f9064e85507739e100a4815))
* **extension:** add Firefox MV3 support, OAuth redirect & AMO packaging ([#5976](https://github.com/open-artifacts-ai/open-artifacts/issues/5976)) ([#5979](https://github.com/open-artifacts-ai/open-artifacts/issues/5979)) ([503e360](https://github.com/open-artifacts-ai/open-artifacts/commit/503e3609a362de0597a377743142bb827a737e0f))
* **extension:** restyle Options and Publish a folder pages to Studio design ([#6012](https://github.com/open-artifacts-ai/open-artifacts/issues/6012)) ([c903757](https://github.com/open-artifacts-ai/open-artifacts/commit/c903757e3e0482148cddbb95146a882146b24562))
* **graph:** Knowledge Graph Slice 1 schema, backlinks, entities, lineage API & MCP ([#5718](https://github.com/open-artifacts-ai/open-artifacts/issues/5718)) ([#5758](https://github.com/open-artifacts-ai/open-artifacts/issues/5758)) ([f46b39e](https://github.com/open-artifacts-ai/open-artifacts/commit/f46b39e4fcb43fcf6cb9560e994928e89e3e8d58))
* **inbox:** add Gmail-style Select all matching UI and cross-page bulk triage ([#5708](https://github.com/open-artifacts-ai/open-artifacts/issues/5708) Slice 2) ([#5729](https://github.com/open-artifacts-ai/open-artifacts/issues/5729)) ([8ffccc1](https://github.com/open-artifacts-ai/open-artifacts/commit/8ffccc1fb5637b6601f63abe719b59d430251483))
* **inbox:** add query-scoped bulk triage and total matching count ([#5708](https://github.com/open-artifacts-ai/open-artifacts/issues/5708) Slice 1) ([#5713](https://github.com/open-artifacts-ai/open-artifacts/issues/5713)) ([686d5f5](https://github.com/open-artifacts-ai/open-artifacts/commit/686d5f51236a62007f47573bdcf9990e1efb8175))
* **ios,capture:** align Share Sheet extension with v6 DoR and add offline queue ([#5724](https://github.com/open-artifacts-ai/open-artifacts/issues/5724)) ([#5810](https://github.com/open-artifacts-ai/open-artifacts/issues/5810)) ([078e28e](https://github.com/open-artifacts-ai/open-artifacts/commit/078e28e8fbd7dd0fca6167c34f8f196eda690ae9))
* **ios:** adopt iOS 26 Liquid Glass and native SwiftUI navigation ([#5493](https://github.com/open-artifacts-ai/open-artifacts/issues/5493) Slice 1) ([#5563](https://github.com/open-artifacts-ai/open-artifacts/issues/5563)) ([8a15687](https://github.com/open-artifacts-ai/open-artifacts/commit/8a15687614a902b15546a9c9cdb88b2e893e0a56))
* **ios:** Appearance theme picker, Share Extension Liquid Glass & voice/a11y polish ([#5493](https://github.com/open-artifacts-ai/open-artifacts/issues/5493) Slice 4, [#4657](https://github.com/open-artifacts-ai/open-artifacts/issues/4657)) ([#5566](https://github.com/open-artifacts-ai/open-artifacts/issues/5566)) ([7d01428](https://github.com/open-artifacts-ai/open-artifacts/commit/7d0142886b9ded6d7ff7733c4c78c3505c5a2b8b))
* **ios:** close final iPhone v2 and Theme Picker parity gaps ([#5885](https://github.com/open-artifacts-ai/open-artifacts/issues/5885)) ([e806c17](https://github.com/open-artifacts-ai/open-artifacts/commit/e806c17df06df5928030a62167ce96164f75119c))
* **ios:** Inbox, Library & Agents Web UX parity and native .searchable ([#5493](https://github.com/open-artifacts-ai/open-artifacts/issues/5493) Slice 2) ([#5568](https://github.com/open-artifacts-ai/open-artifacts/issues/5568)) ([a24ed97](https://github.com/open-artifacts-ai/open-artifacts/commit/a24ed97258eba2d312b5f8f42cdf3a246bc16225))
* **landing,docs:** refresh landing sections, Kimi Code setup, Assistant, Slides and config guides ([#1457](https://github.com/open-artifacts-ai/open-artifacts/issues/1457)) ([#5712](https://github.com/open-artifacts-ai/open-artifacts/issues/5712)) ([978e39f](https://github.com/open-artifacts-ai/open-artifacts/commit/978e39f183732001990708167f85dfee9d59b52a))
* **landing:** download Desktop installer directly from hero with architecture dropdown ([#5966](https://github.com/open-artifacts-ai/open-artifacts/issues/5966)) ([#6013](https://github.com/open-artifacts-ai/open-artifacts/issues/6013)) ([abcfc33](https://github.com/open-artifacts-ai/open-artifacts/commit/abcfc33edda27884481e0cb109da0e6d3db3c8ce))
* **landing:** fix video capture after docs migration and add R2 /videos/* delivery ([#4943](https://github.com/open-artifacts-ai/open-artifacts/issues/4943)) ([#5893](https://github.com/open-artifacts-ai/open-artifacts/issues/5893)) ([cb06bba](https://github.com/open-artifacts-ai/open-artifacts/commit/cb06bbaff9b05b32ccbee2e7aff52cb985316388))
* **landing:** replace Hero 'Try the demo' with 'Open in your browser' ([#6098](https://github.com/open-artifacts-ai/open-artifacts/issues/6098)) ([#6119](https://github.com/open-artifacts-ai/open-artifacts/issues/6119)) ([efc600d](https://github.com/open-artifacts-ai/open-artifacts/commit/efc600d075a0ce5480e680389f15cfb658584a4b))
* **library,ai:** add Library Assistant v6 floating pill, conversation, and drafting ([#5665](https://github.com/open-artifacts-ai/open-artifacts/issues/5665)) ([c6f444e](https://github.com/open-artifacts-ai/open-artifacts/commit/c6f444e6da7df544d86c52c00accbeff7e2d03f5))
* **library:** add 1px border shimmer every 8s to Library @Assistant pill ([#5719](https://github.com/open-artifacts-ai/open-artifacts/issues/5719)) ([#5728](https://github.com/open-artifacts-ai/open-artifacts/issues/5728)) ([2429524](https://github.com/open-artifacts-ai/open-artifacts/commit/242952465f5dfea00710a8d0d971dabac0dcc712))
* **local-scan,bus-cli:** add @oa/local-scan library and oa-bus scan subcommand ([#5643](https://github.com/open-artifacts-ai/open-artifacts/issues/5643) Slice 1) ([#5645](https://github.com/open-artifacts-ai/open-artifacts/issues/5645)) ([78995c2](https://github.com/open-artifacts-ai/open-artifacts/commit/78995c271d329682a1567ca72fbfccf04eb9aad6))
* **mcp,ai:** OA Instance Config MCP with default @Assistant access behind mcp.instance_config ([#5431](https://github.com/open-artifacts-ai/open-artifacts/issues/5431)) ([#5674](https://github.com/open-artifacts-ai/open-artifacts/issues/5674)) ([303306b](https://github.com/open-artifacts-ai/open-artifacts/commit/303306bf6aec9bf39e4a7ce625ba58363740cf17))
* **mcp:** align MCP tool descriptions, annotations, and schemas for connector directories ([#5661](https://github.com/open-artifacts-ai/open-artifacts/issues/5661)) ([#5667](https://github.com/open-artifacts-ai/open-artifacts/issues/5667)) ([17961fc](https://github.com/open-artifacts-ai/open-artifacts/commit/17961fc7e0c9da84adfa75ddb1ab5d1ecf9b5667))
* **mcp:** per-user listing & revocation of gateway_grants + clientName propagation ([#6048](https://github.com/open-artifacts-ai/open-artifacts/issues/6048)) ([b3bed35](https://github.com/open-artifacts-ai/open-artifacts/commit/b3bed35be7863decad46025194d9ea36a8ce7c59))
* **members:** redesign Invite people as single-field inline chip dialog ([#5700](https://github.com/open-artifacts-ai/open-artifacts/issues/5700)) ([#5730](https://github.com/open-artifacts-ai/open-artifacts/issues/5730)) ([e1505af](https://github.com/open-artifacts-ai/open-artifacts/commit/e1505af94c83e9db5426e59040c4638c78ecee07))
* **members:** switch Members table to activity-only status (DoR 9dWcLuQjMfNUJcwh) ([#5753](https://github.com/open-artifacts-ai/open-artifacts/issues/5753)) ([3ebb50d](https://github.com/open-artifacts-ai/open-artifacts/commit/3ebb50d66debd8e9ded4c552dd4b79bf676ec10b))
* **memory,analytics:** add recall_mode/hit_bucket MCP telemetry ([#5166](https://github.com/open-artifacts-ai/open-artifacts/issues/5166) Slice 1) ([#5678](https://github.com/open-artifacts-ai/open-artifacts/issues/5678)) ([517447a](https://github.com/open-artifacts-ai/open-artifacts/commit/517447a607b080794b9eed5f57d5e4b697ef0861))
* **memory,onboarding:** add batched private memory proposals API and distillation ([#5643](https://github.com/open-artifacts-ai/open-artifacts/issues/5643) Slice 2) ([#5647](https://github.com/open-artifacts-ai/open-artifacts/issues/5647)) ([2034683](https://github.com/open-artifacts-ai/open-artifacts/commit/20346833db6fd35dd00dc682432a76672b17a2f8))
* **memory:** [#5643](https://github.com/open-artifacts-ai/open-artifacts/issues/5643) Slice 3A local packet scanner, Export ZIP parser, idempotent distill & stage_memory_proposals MCP ([#5757](https://github.com/open-artifacts-ai/open-artifacts/issues/5757)) ([7b986e7](https://github.com/open-artifacts-ai/open-artifacts/commit/7b986e7ab56494570200de372d19a8606ebc6596))
* **onboarding:** 5-screen new-user onboarding wizard UI & Desktop Screen 4 integration ([#6109](https://github.com/open-artifacts-ai/open-artifacts/issues/6109) Slice 2) ([#6146](https://github.com/open-artifacts-ai/open-artifacts/issues/6146)) ([2c456d2](https://github.com/open-artifacts-ai/open-artifacts/commit/2c456d25024b65e72efcabdb63a061cecd076b3a))
* **onboarding:** 5-screen onboarding wizard backend, migration, flag & starter Ask API ([#6109](https://github.com/open-artifacts-ai/open-artifacts/issues/6109) Slice 1) ([#6136](https://github.com/open-artifacts-ai/open-artifacts/issues/6136)) ([3e2a23f](https://github.com/open-artifacts-ai/open-artifacts/commit/3e2a23fbcf3aaf9749acc02c2bfa971855c01433))
* **onboarding:** Desktop-first onboarding behind onboarding.desktop_first ([#5851](https://github.com/open-artifacts-ai/open-artifacts/issues/5851)) ([#5898](https://github.com/open-artifacts-ai/open-artifacts/issues/5898)) ([fb50464](https://github.com/open-artifacts-ai/open-artifacts/commit/fb50464c7d08e6c49e7a7f0a7671e54928520248))
* **provisioning-contract:** export mock-parity for Node-pure contract tests ([#5628](https://github.com/open-artifacts-ai/open-artifacts/issues/5628)) ([516a507](https://github.com/open-artifacts-ai/open-artifacts/commit/516a5072be44ed4ec349c4ddd7f4ae0196c39d5e))
* **release:** build and attach Chrome extension zip and SHA-256 to GitHub Releases ([#5969](https://github.com/open-artifacts-ai/open-artifacts/issues/5969)) ([#5971](https://github.com/open-artifacts-ai/open-artifacts/issues/5971)) ([e9ac899](https://github.com/open-artifacts-ai/open-artifacts/commit/e9ac899167f4dd641f5cb6255cac3422a394578d))
* **search:** add 4-path staging benchmark for semantic Library search ([#5705](https://github.com/open-artifacts-ai/open-artifacts/issues/5705)) ([#5792](https://github.com/open-artifacts-ai/open-artifacts/issues/5792)) ([bb4bcdc](https://github.com/open-artifacts-ai/open-artifacts/commit/bb4bcdc2dad30834d547922e5e0f38554ab5c84b))
* **search:** add test-only library-index hook for staging retrieval benchmarks ([#5706](https://github.com/open-artifacts-ai/open-artifacts/issues/5706)) ([#5890](https://github.com/open-artifacts-ai/open-artifacts/issues/5890)) ([f81f6bb](https://github.com/open-artifacts-ai/open-artifacts/commit/f81f6bbb01c030007e4e85393315122c24de39b2))
* **search:** rank Library vectors in the workspace database ([#5706](https://github.com/open-artifacts-ai/open-artifacts/issues/5706)) ([#5935](https://github.com/open-artifacts-ai/open-artifacts/issues/5935)) ([5d17be1](https://github.com/open-artifacts-ai/open-artifacts/commit/5d17be1ce5ccb0dcb685f287e9d0136522754ced))
* **search:** semantic Library search behind search.semantic_library ([#5705](https://github.com/open-artifacts-ai/open-artifacts/issues/5705)) ([#5737](https://github.com/open-artifacts-ai/open-artifacts/issues/5737)) ([c150a22](https://github.com/open-artifacts-ai/open-artifacts/commit/c150a22b891bebfb702ecc87e3d28b5ad9bdc53c))
* **search:** switch DO-local Library search to BGE Small 384d at 0.59 threshold ([#5706](https://github.com/open-artifacts-ai/open-artifacts/issues/5706)) ([#5961](https://github.com/open-artifacts-ai/open-artifacts/issues/5961)) ([8a5c251](https://github.com/open-artifacts-ai/open-artifacts/commit/8a5c25102653f91fda91373c50a791fa8fba8dea))
* **server:** add narrow OPTOUT gate and verify SHARING parity on MCP gateway (cloud [#869](https://github.com/open-artifacts-ai/open-artifacts/issues/869)) ([#6047](https://github.com/open-artifacts-ai/open-artifacts/issues/6047)) ([821eba8](https://github.com/open-artifacts-ai/open-artifacts/commit/821eba86b754118d53458ae750c23021de10910e))
* **server:** read-only MCP gateway admission preflight (cloud [#869](https://github.com/open-artifacts-ai/open-artifacts/issues/869)) ([#6046](https://github.com/open-artifacts-ai/open-artifacts/issues/6046)) ([114c97b](https://github.com/open-artifacts-ai/open-artifacts/commit/114c97b56c87108b6ca2828ce98557354156ce5e))
* **settings:** AI Apps & Tokens tab, unified Connected apps, and consolidated stream tokens ([#6106](https://github.com/open-artifacts-ai/open-artifacts/issues/6106), [#6107](https://github.com/open-artifacts-ai/open-artifacts/issues/6107)) ([#6112](https://github.com/open-artifacts-ai/open-artifacts/issues/6112)) ([a8fe88a](https://github.com/open-artifacts-ai/open-artifacts/commit/a8fe88a9d1e15a8762db1d7304c324b12a3e8c37))
* **settings:** redesign Plan & Invites to mirror landing pricing and remove ← Workspace ([#6077](https://github.com/open-artifacts-ai/open-artifacts/issues/6077)) ([#6079](https://github.com/open-artifacts-ai/open-artifacts/issues/6079)) ([6502e20](https://github.com/open-artifacts-ai/open-artifacts/commit/6502e20b48c4c8bcbd705a3cd228897e856585d4))
* **slides:** add real-iframe spatial editing overlays and scaled filmstrip thumbnails ([#5257](https://github.com/open-artifacts-ai/open-artifacts/issues/5257)) ([#5690](https://github.com/open-artifacts-ai/open-artifacts/issues/5690)) ([e5c9291](https://github.com/open-artifacts-ai/open-artifacts/commit/e5c92919453d6cfd16e47d845075a463d6e69f24))
* **videos:** film the launch cut and five tutorials with a new camera ([#5901](https://github.com/open-artifacts-ai/open-artifacts/issues/5901)) ([35f00f3](https://github.com/open-artifacts-ai/open-artifacts/commit/35f00f391ad6de7300e4d615a58d6678cee34f9e))
* **viewer,share:** add interactive page permission request prompt and Share indicator ([#5710](https://github.com/open-artifacts-ai/open-artifacts/issues/5710)) ([#5716](https://github.com/open-artifacts-ai/open-artifacts/issues/5716)) ([80666d1](https://github.com/open-artifacts-ai/open-artifacts/commit/80666d11effc1bf905ac10426c8e900eb842ffcb))


### Bug Fixes

* **agent-actions:** complete reply and data runs on the agent's comment or data write ([#5715](https://github.com/open-artifacts-ai/open-artifacts/issues/5715)) ([#5732](https://github.com/open-artifacts-ai/open-artifacts/issues/5732)) ([56ce017](https://github.com/open-artifacts-ai/open-artifacts/commit/56ce017b4a9003f0bdded08b04572ad96888610e))
* **agent-actions:** compute live role online state in pagePublisher ([#5797](https://github.com/open-artifacts-ai/open-artifacts/issues/5797)) ([#5799](https://github.com/open-artifacts-ai/open-artifacts/issues/5799)) ([4c6a37b](https://github.com/open-artifacts-ai/open-artifacts/commit/4c6a37b20b6667bbe9e86a19a195735d5959b7d1))
* **ai,bus:** expose oa_bus tools to Library @Assistant ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5804](https://github.com/open-artifacts-ai/open-artifacts/issues/5804)) ([47a6330](https://github.com/open-artifacts-ai/open-artifacts/commit/47a633017f493bae8b8f4a254e138328461f6527))
* **ai,library:** always show pending/working indicator on send with stuck/timeout escape hatch ([#6025](https://github.com/open-artifacts-ai/open-artifacts/issues/6025)) ([#6027](https://github.com/open-artifacts-ai/open-artifacts/issues/6027)) ([9609d55](https://github.com/open-artifacts-ai/open-artifacts/commit/9609d55e2e5549125bd875892605c9996c13960d))
* **ai,library:** enforce server-side turn timeout and guaranteed settlement on stuck ai.library_thread turns ([#6029](https://github.com/open-artifacts-ai/open-artifacts/issues/6029)) ([#6030](https://github.com/open-artifacts-ai/open-artifacts/issues/6030)) ([980faa9](https://github.com/open-artifacts-ai/open-artifacts/commit/980faa961020df7739cdca2d6718e8bacabd746d))
* **ai,library:** load persistent @Assistant thread history in background with explicit loading state ([#6028](https://github.com/open-artifacts-ai/open-artifacts/issues/6028)) ([284a4c7](https://github.com/open-artifacts-ai/open-artifacts/commit/284a4c73ed0fdeb7806236fb19e8b5a1ec727819))
* **ai,library:** route outbound [@mentions](https://github.com/mentions) of named agents from Library composer ([#6043](https://github.com/open-artifacts-ai/open-artifacts/issues/6043)) ([#6044](https://github.com/open-artifacts-ai/open-artifacts/issues/6044)) ([e2df849](https://github.com/open-artifacts-ai/open-artifacts/commit/e2df8497ec7a0514ae02765ee011770c8271632d))
* **ai,library:** scroll failed @Assistant message Retry row into view ([#5999](https://github.com/open-artifacts-ai/open-artifacts/issues/5999)) ([#6002](https://github.com/open-artifacts-ai/open-artifacts/issues/6002)) ([3a6bdca](https://github.com/open-artifacts-ai/open-artifacts/commit/3a6bdca3139968aabca2588afd7fda99ea31904d))
* **ai:** accept equivalent Slides inputs and bound rejected retries ([#5642](https://github.com/open-artifacts-ai/open-artifacts/issues/5642)) ([ee65d62](https://github.com/open-artifacts-ai/open-artifacts/commit/ee65d62cff5d256ab9e97049a6d66db3e7d54b47))
* **ai:** accept the advertised description when creating Slides ([#5646](https://github.com/open-artifacts-ai/open-artifacts/issues/5646)) ([c1aea55](https://github.com/open-artifacts-ai/open-artifacts/commit/c1aea559a81258a1782edde3f9b730934bc15d96))
* **ai:** bind reviewed Trash actions inside the existing write transaction ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5550](https://github.com/open-artifacts-ai/open-artifacts/issues/5550)) ([2744991](https://github.com/open-artifacts-ai/open-artifacts/commit/2744991cbeb66449a473a4823a51a1d20f686987))
* **ai:** describe how to reach settings in the active tool catalog ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5857](https://github.com/open-artifacts-ai/open-artifacts/issues/5857)) ([9c13c8b](https://github.com/open-artifacts-ai/open-artifacts/commit/9c13c8b56bdaac658e680bdea36570fefa033e77))
* **ai:** distinguish unreadable Docs from edit access refusals ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429), [#6170](https://github.com/open-artifacts-ai/open-artifacts/issues/6170)) ([#6187](https://github.com/open-artifacts-ai/open-artifacts/issues/6187)) ([7e02b40](https://github.com/open-artifacts-ai/open-artifacts/commit/7e02b402bfd64afa01072dca4363dc9648e6b953))
* **ai:** guard private page attachments against changed links and access ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5536](https://github.com/open-artifacts-ai/open-artifacts/issues/5536)) ([32151c5](https://github.com/open-artifacts-ai/open-artifacts/commit/32151c5caa212bc56c3014225e42ba0365a48b11))
* **ai:** guard Trash previews for private pages and empty personal folders ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5548](https://github.com/open-artifacts-ai/open-artifacts/issues/5548)) ([693d3de](https://github.com/open-artifacts-ai/open-artifacts/commit/693d3de6e3a15f87197f5d1f6f13b4a887681d3a))
* **ai:** guard withdrawal against a changed or answered Ask ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5524](https://github.com/open-artifacts-ai/open-artifacts/issues/5524)) ([e418f34](https://github.com/open-artifacts-ai/open-artifacts/commit/e418f34ddb067747ab405c7d03a7cb28c89a2d42))
* **ai:** keep @Assistant universal and remove read-only handle input ([#5584](https://github.com/open-artifacts-ai/open-artifacts/issues/5584)) ([#5588](https://github.com/open-artifacts-ai/open-artifacts/issues/5588)) ([68725af](https://github.com/open-artifacts-ai/open-artifacts/commit/68725af833392763032117be4f6c966c4681b916))
* **ai:** match private Library context prompts to page-only writes ([#5993](https://github.com/open-artifacts-ai/open-artifacts/issues/5993)) ([79f701d](https://github.com/open-artifacts-ai/open-artifacts/commit/79f701d270087de05e32551ccdb98514618fe584))
* **ai:** preserve saved answers and watches on member credit refusals ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5605](https://github.com/open-artifacts-ai/open-artifacts/issues/5605)) ([d711fd6](https://github.com/open-artifacts-ai/open-artifacts/commit/d711fd679df550a8d81f7d3953706965d6278bbf))
* **ai:** reduce prepaid shares proportionally while protecting active holds ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5618](https://github.com/open-artifacts-ai/open-artifacts/issues/5618)) ([9e776d8](https://github.com/open-artifacts-ai/open-artifacts/commit/9e776d82fea9d8d1f5cbd249c110e2c5a01e1f1f))
* **ai:** refuse unbound record deletes and compare the entire reviewed record ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5519](https://github.com/open-artifacts-ai/open-artifacts/issues/5519)) ([818ee50](https://github.com/open-artifacts-ai/open-artifacts/commit/818ee5062c53f13ddf204cc346caaf1b99aa50e2))
* **ai:** remove @Assistant background watches (ai.assistant_watches) ([#5620](https://github.com/open-artifacts-ai/open-artifacts/issues/5620)) ([#5622](https://github.com/open-artifacts-ai/open-artifacts/issues/5622)) ([52c53a0](https://github.com/open-artifacts-ai/open-artifacts/commit/52c53a02d7972c57e0867f3dd537987032d9d52b))
* **ai:** require settings confirmation for page text in comment anchors ([#5897](https://github.com/open-artifacts-ai/open-artifacts/issues/5897)) ([737481f](https://github.com/open-artifacts-ai/open-artifacts/commit/737481f5a22dc56d093b2e84bd576958adbf8ac5))
* **ai:** scope peer outreach to the current request ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5837](https://github.com/open-artifacts-ai/open-artifacts/issues/5837)) ([705780a](https://github.com/open-artifacts-ai/open-artifacts/commit/705780a78c74c1a33c0faf871cd8b310f7440af0))
* **ai:** share the MCP schema formatter after narrowing Assistant tools ([#5671](https://github.com/open-artifacts-ai/open-artifacts/issues/5671)) ([6054076](https://github.com/open-artifacts-ai/open-artifacts/commit/6054076758944d26d6e2ceab0c6d029a61b54a31))
* **ai:** show a valid Slides manifest and a safe correction on invalid input ([#5638](https://github.com/open-artifacts-ai/open-artifacts/issues/5638)) ([044eb0c](https://github.com/open-artifacts-ai/open-artifacts/commit/044eb0cb0f0f295a4660b14e255302b76a4e453a))
* **asks:** backfill legacy ask_effects and stop reading retired tables ([#4730](https://github.com/open-artifacts-ai/open-artifacts/issues/4730)) ([#5927](https://github.com/open-artifacts-ai/open-artifacts/issues/5927)) ([291d399](https://github.com/open-artifacts-ai/open-artifacts/commit/291d3991338b5cdc04ed921872f7f3e4a9eb0378))
* **asks:** reserve "__own" option id alongside "other" ([#3588](https://github.com/open-artifacts-ai/open-artifacts/issues/3588)) ([#5936](https://github.com/open-artifacts-ai/open-artifacts/issues/5936)) ([a9eb5bb](https://github.com/open-artifacts-ai/open-artifacts/commit/a9eb5bbf850d58b6a0b796343b8c4f5644eb930a))
* **assistant:** move Save identity bar under Handle & Avatar and fix end-to-end [@mention](https://github.com/mention) propagation ([#6138](https://github.com/open-artifacts-ai/open-artifacts/issues/6138)) ([#6140](https://github.com/open-artifacts-ai/open-artifacts/issues/6140)) ([bdf4d87](https://github.com/open-artifacts-ai/open-artifacts/commit/bdf4d8719783a6b2b086eab827994a998af1c7fa))
* **auth:** bootstrap OWNER_EMAIL as owner during email-code sign-in ([#6172](https://github.com/open-artifacts-ai/open-artifacts/issues/6172)) ([#6182](https://github.com/open-artifacts-ai/open-artifacts/issues/6182)) ([a9d8382](https://github.com/open-artifacts-ai/open-artifacts/commit/a9d838240e1e20661fb257eeefe139f6a7ee78ae))
* **auth:** switch reduced-motion play button to 44px circle at &lt;=1000px ([#5964](https://github.com/open-artifacts-ai/open-artifacts/issues/5964)) ([#5974](https://github.com/open-artifacts-ai/open-artifacts/issues/5974)) ([ba12d73](https://github.com/open-artifacts-ai/open-artifacts/commit/ba12d73048a358647cd3dcf25792f3674787499c))
* **billing:** refresh the plan after Checkout, answer subscription_exists, read the portal body ([#5696](https://github.com/open-artifacts-ai/open-artifacts/issues/5696)) ([2238614](https://github.com/open-artifacts-ai/open-artifacts/commit/2238614fae94522b2ffba75cf324d5f7372a8a89))
* **bus-daemon,bus-cli:** resolve .git in pure Node so fresh macOS never prompts for Xcode CLT ([#6057](https://github.com/open-artifacts-ai/open-artifacts/issues/6057)) ([#6059](https://github.com/open-artifacts-ai/open-artifacts/issues/6059)) ([7a7e987](https://github.com/open-artifacts-ai/open-artifacts/commit/7a7e9874798f3989178068ea3d7a6fa302acd61d))
* **bus-daemon:** fence agent_ok and hello_ok in lanes-carry test ([#5631](https://github.com/open-artifacts-ai/open-artifacts/issues/5631)) ([11bbc9b](https://github.com/open-artifacts-ai/open-artifacts/commit/11bbc9b8d2804187a819c14b0518b5238a227760))
* **bus,agents:** user-named CyberStrike, Pi and Codex sessions read as named ([#3652](https://github.com/open-artifacts-ai/open-artifacts/issues/3652)) ([#5859](https://github.com/open-artifacts-ai/open-artifacts/issues/5859)) ([b817573](https://github.com/open-artifacts-ai/open-artifacts/commit/b817573a79f91a4a89dc9904bd40c8a4e3f7d1b6))
* **bus,dashboard:** reconcile live agent/role presence in Library thread sends ([#6024](https://github.com/open-artifacts-ai/open-artifacts/issues/6024)) ([#6026](https://github.com/open-artifacts-ai/open-artifacts/issues/6026)) ([1790e91](https://github.com/open-artifacts-ai/open-artifacts/commit/1790e91d5843e9667bd37b7ba2aba6627fc7c3ce))
* **bus/agy:** persist BRIEF_RULES in oa-bus plugin rules/AGENTS.md across /compact ([#5778](https://github.com/open-artifacts-ai/open-artifacts/issues/5778)) ([#5780](https://github.com/open-artifacts-ai/open-artifacts/issues/5780)) ([32f3cd3](https://github.com/open-artifacts-ai/open-artifacts/commit/32f3cd369345097c0ac754c57f2c15c7ddf163b9))
* **bus:** add Hermes proof durability, symlink/home lookup, and stabilize /mcp proof tests (Refs [#1856](https://github.com/open-artifacts-ai/open-artifacts/issues/1856)) ([#5881](https://github.com/open-artifacts-ai/open-artifacts/issues/5881)) ([90c9d62](https://github.com/open-artifacts-ai/open-artifacts/commit/90c9d62c85543133ded131656b219011fcc4da96))
* **bus:** allow 0664 group-writable git worktree metadata on Linux ([#5675](https://github.com/open-artifacts-ai/open-artifacts/issues/5675)) ([#5676](https://github.com/open-artifacts-ai/open-artifacts/issues/5676)) ([029f4de](https://github.com/open-artifacts-ai/open-artifacts/commit/029f4dedcb1fac61f5bfa88ea68fc24db99f9a1f))
* **bus:** allow user-confirmed role takeover from offline sessions and fix offline copy ([#5663](https://github.com/open-artifacts-ai/open-artifacts/issues/5663)) ([fa58c2d](https://github.com/open-artifacts-ai/open-artifacts/commit/fa58c2d7f760aaf181638ca364d08b919905c0d4))
* **bus:** record per-call Codex link verdicts across metadata and no-daemon paths ([#3325](https://github.com/open-artifacts-ai/open-artifacts/issues/3325)) ([#5945](https://github.com/open-artifacts-ai/open-artifacts/issues/5945)) ([446a89a](https://github.com/open-artifacts-ai/open-artifacts/commit/446a89ad931407c769113db328b571bce8e7ffd9))
* **bus:** remove unused bus.send_only feature ([#4984](https://github.com/open-artifacts-ai/open-artifacts/issues/4984)) ([#5787](https://github.com/open-artifacts-ai/open-artifacts/issues/5787)) ([20eb065](https://github.com/open-artifacts-ai/open-artifacts/commit/20eb06529e0c5a6682d11947bccf7e5cd0436d4a))
* **bus:** resolve git worktrees to mapped repo instance and prevent silent unmapped self ([#3239](https://github.com/open-artifacts-ai/open-artifacts/issues/3239)) ([#5938](https://github.com/open-artifacts-ai/open-artifacts/issues/5938)) ([ca9b506](https://github.com/open-artifacts-ai/open-artifacts/commit/ca9b5068412a5ee5d614d248a818f617d26448ff))
* **bus:** run Claude Code clear waiting-hooks async with late-clear guard ([#5704](https://github.com/open-artifacts-ai/open-artifacts/issues/5704)) ([#5791](https://github.com/open-artifacts-ai/open-artifacts/issues/5791)) ([fa0e7f5](https://github.com/open-artifacts-ai/open-artifacts/commit/fa0e7f56790c6e4e1d476e755ab4009ba1305056))
* **bus:** start the Antigravity watcher as a daemon command ([#6055](https://github.com/open-artifacts-ai/open-artifacts/issues/6055)) ([#6056](https://github.com/open-artifacts-ai/open-artifacts/issues/6056)) ([01b8d7c](https://github.com/open-artifacts-ai/open-artifacts/commit/01b8d7c18a57adb72dd9a6807175f2ae21b60489))
* **bus:** surface agy_hello split-brain refusal and block duplicate-PID writes ([#3520](https://github.com/open-artifacts-ai/open-artifacts/issues/3520)) ([#5940](https://github.com/open-artifacts-ai/open-artifacts/issues/5940)) ([704f01b](https://github.com/open-artifacts-ai/open-artifacts/commit/704f01bb8d961a0649bd4086c63acdd12bee8bb4))
* **chat:** drop retired Page Chat D1 tables ([#4651](https://github.com/open-artifacts-ai/open-artifacts/issues/4651) Slice 2) ([#5342](https://github.com/open-artifacts-ai/open-artifacts/issues/5342)) ([50e33ee](https://github.com/open-artifacts-ai/open-artifacts/commit/50e33eeb53605a89cf2850876dcd5e202b8aa3d3))
* **ci:** guard desktop-release downstream jobs against skipped sign-windows-app ([#5701](https://github.com/open-artifacts-ai/open-artifacts/issues/5701)) ([#5802](https://github.com/open-artifacts-ai/open-artifacts/issues/5802)) ([5c89509](https://github.com/open-artifacts-ai/open-artifacts/commit/5c89509ee633afcc06acade74eb2b6cc708b9c72))
* **comments/bus:** resolve live identity/role in threadReply and distinguish drop from expiry ([#5779](https://github.com/open-artifacts-ai/open-artifacts/issues/5779)) ([#5781](https://github.com/open-artifacts-ai/open-artifacts/issues/5781)) ([fcf7e48](https://github.com/open-artifacts-ai/open-artifacts/commit/fcf7e48565208d16cc97f4124a50abca717cbb74))
* **comments:** keep a role's avatar when its hub answers late ([#5687](https://github.com/open-artifacts-ai/open-artifacts/issues/5687)) ([#5698](https://github.com/open-artifacts-ai/open-artifacts/issues/5698)) ([5144d57](https://github.com/open-artifacts-ai/open-artifacts/commit/5144d5761610dc3135bca6e24a395516b3e6c405))
* **comments:** keep WhoIsNotified dropdown usable on mobile web and compact composer ([#5652](https://github.com/open-artifacts-ai/open-artifacts/issues/5652)) ([989a121](https://github.com/open-artifacts-ai/open-artifacts/commit/989a121f350a7711b50b03fb5d8950b58e69b9a6))
* **comments:** revert PR [#5892](https://github.com/open-artifacts-ai/open-artifacts/issues/5892) (asks.human_create, Closes [#2666](https://github.com/open-artifacts-ai/open-artifacts/issues/2666)) ([#5925](https://github.com/open-artifacts-ai/open-artifacts/issues/5925)) ([542cfbe](https://github.com/open-artifacts-ai/open-artifacts/commit/542cfbea2d2560e3ea0636b73cb0fa830e626447))
* **comments:** sort notes, unplaced, and orphans newest-first and scroll submitted comments into view ([#6070](https://github.com/open-artifacts-ai/open-artifacts/issues/6070)) ([1652142](https://github.com/open-artifacts-ai/open-artifacts/commit/1652142f0d1ada66a189aeb1a83775ba336a95f9))
* **connectors:** close [#5846](https://github.com/open-artifacts-ai/open-artifacts/issues/5846) audit gaps and ship Connectors Redesign ([#5868](https://github.com/open-artifacts-ai/open-artifacts/issues/5868)) ([8b4ca9d](https://github.com/open-artifacts-ai/open-artifacts/commit/8b4ca9df3377ba9944e4195b3a095401ccc1fcc3))
* **connectors:** make 1-click OAuth presets connect or say why they can't ([#5839](https://github.com/open-artifacts-ai/open-artifacts/issues/5839)) ([#5852](https://github.com/open-artifacts-ai/open-artifacts/issues/5852)) ([c882389](https://github.com/open-artifacts-ai/open-artifacts/commit/c88238945d4a8e1b0ec993a3404470f3664cf631))
* consolidate open-artifacts.com/docs onto docs.open-artifacts.com ([#5822](https://github.com/open-artifacts-ai/open-artifacts/issues/5822)) ([182f123](https://github.com/open-artifacts-ai/open-artifacts/commit/182f12382897a9db06185c5e338afc271569fbcc))
* **dashboard,mobile:** match owner and live agent face sizes and fix highlight ring clipping in header ([#5847](https://github.com/open-artifacts-ai/open-artifacts/issues/5847)) ([9e5a418](https://github.com/open-artifacts-ai/open-artifacts/commit/9e5a418f6babe614925a9ef5163b05e6e5c06aa8))
* **dashboard:** clarify ambiguous 'Cancel' copy on Agent Actions Delivered pill ([#5850](https://github.com/open-artifacts-ai/open-artifacts/issues/5850)) ([ecb7732](https://github.com/open-artifacts-ai/open-artifacts/commit/ecb77324f8134b7597056f899acb401e7d0548c1))
* **dashboard:** quiet background useViewerPin errors, dedupe toasts, and clarify copy ([#6071](https://github.com/open-artifacts-ai/open-artifacts/issues/6071)) ([#6073](https://github.com/open-artifacts-ai/open-artifacts/issues/6073)) ([c53a699](https://github.com/open-artifacts-ai/open-artifacts/commit/c53a6994dd1e49eacaeff3fde39e172f78e72078))
* **db:** drop retired artifacts.chat columns ([#5679](https://github.com/open-artifacts-ai/open-artifacts/issues/5679)) ([#5865](https://github.com/open-artifacts-ai/open-artifacts/issues/5865)) ([6a9be95](https://github.com/open-artifacts-ai/open-artifacts/commit/6a9be95f42bce190cd6f90892f26118742ba8ed0))
* **db:** drop retired assistant_watches tables and sweep assistant_watch effects ([#5634](https://github.com/open-artifacts-ai/open-artifacts/issues/5634)) ([27e9dd3](https://github.com/open-artifacts-ai/open-artifacts/commit/27e9dd32d5fd23caabda3a2ef961010139fe908b))
* **db:** drop unused bus_send_keys table ([#5795](https://github.com/open-artifacts-ai/open-artifacts/issues/5795)) ([#5843](https://github.com/open-artifacts-ai/open-artifacts/issues/5843)) ([7f8cfcc](https://github.com/open-artifacts-ai/open-artifacts/commit/7f8cfccbdba2034cfd36a03455b04be3137f5b7e))
* **desktop:** harden multi-instance routing, tabs & removal + E2E suite ([#4283](https://github.com/open-artifacts-ai/open-artifacts/issues/4283)) ([#5928](https://github.com/open-artifacts-ai/open-artifacts/issues/5928)) ([eaae29a](https://github.com/open-artifacts-ai/open-artifacts/commit/eaae29ac022cdc0185cb2098d0f06862977a38d7))
* **desktop:** resolve bare workspace slugs to staging domain when OA_DESKTOP_ENV=staging ([#6102](https://github.com/open-artifacts-ai/open-artifacts/issues/6102)) ([#6114](https://github.com/open-artifacts-ai/open-artifacts/issues/6114)) ([727d8da](https://github.com/open-artifacts-ai/open-artifacts/commit/727d8da2a5784fbcba41bb2b073ae9cd72ef3352))
* **desktop:** skip auto-update manifests for unsigned preview releases ([#5701](https://github.com/open-artifacts-ai/open-artifacts/issues/5701)) ([#5807](https://github.com/open-artifacts-ai/open-artifacts/issues/5807)) ([22cd19d](https://github.com/open-artifacts-ai/open-artifacts/commit/22cd19d02dc557352dd7b7a0a2902039d7356134))
* **desktop:** sync Appearance to Desktop chrome and Settings panel ([#5703](https://github.com/open-artifacts-ai/open-artifacts/issues/5703)) ([#5707](https://github.com/open-artifacts-ai/open-artifacts/issues/5707)) ([cafdb28](https://github.com/open-artifacts-ai/open-artifacts/commit/cafdb280ea972ea14dd40d42cebbf2e0548e0ab9))
* **doc-ops,mcp,ai:** allow edit_doc and @Assistant to delete or replace tables by tableIndex ([#6152](https://github.com/open-artifacts-ai/open-artifacts/issues/6152)) ([85403cb](https://github.com/open-artifacts-ai/open-artifacts/commit/85403cba8f49870b5134c20e9e38d0eea4fa0d1a))
* **doc:** persist custom image widths when dragged smaller than fit ([#5785](https://github.com/open-artifacts-ai/open-artifacts/issues/5785)) ([#5849](https://github.com/open-artifacts-ai/open-artifacts/issues/5849)) ([f9bdd59](https://github.com/open-artifacts-ai/open-artifacts/commit/f9bdd590cdcc9fc11055486d0fdf9548c9fcdd1e))
* **docs:** clicking an inline Ask highlight opens Comments sidebar instead of floating ask overlay ([#6178](https://github.com/open-artifacts-ai/open-artifacts/issues/6178)) ([a2fc97b](https://github.com/open-artifacts-ai/open-artifacts/commit/a2fc97bd63776c4edb54b18914e443c0ff3d0330))
* **docs:** fix Tiptap/doc-schema Yjs parity, recover hashed code marks, and add structured UNREADABLE diagnostics (Refs [#6170](https://github.com/open-artifacts-ai/open-artifacts/issues/6170)) ([#6180](https://github.com/open-artifacts-ai/open-artifacts/issues/6180)) ([6e4cec3](https://github.com/open-artifacts-ai/open-artifacts/commit/6e4cec3b14bcfec598e8bbffcef3d28089ff1474))
* **docs:** log 1007 bad_frame errors and recover doc sync cleanly ([#6089](https://github.com/open-artifacts-ai/open-artifacts/issues/6089)) ([#6096](https://github.com/open-artifacts-ai/open-artifacts/issues/6096)) ([0d4bb89](https://github.com/open-artifacts-ai/open-artifacts/commit/0d4bb89dc53e00679b468886cd336070ef3fd6d4))
* **e2e:** handle onboarding.desktop_first in staging joins spec ([#6007](https://github.com/open-artifacts-ai/open-artifacts/issues/6007)) ([d32b007](https://github.com/open-artifacts-ai/open-artifacts/commit/d32b007d0b020866a51da36f9d8ea1b033bc8a97))
* **e2e:** match 6-digit code copy in staging joins spec ([#6000](https://github.com/open-artifacts-ai/open-artifacts/issues/6000)) ([8a38ed9](https://github.com/open-artifacts-ai/open-artifacts/commit/8a38ed9cd447fec6c8b14532c303e236d5064a65))
* **e2e:** verify T19 viewer permissions on both navigation layouts ([#5632](https://github.com/open-artifacts-ai/open-artifacts/issues/5632)) ([3d45d2a](https://github.com/open-artifacts-ai/open-artifacts/commit/3d45d2a9ec9e63dcc191e6597adda0895e992dc8))
* **extension:** show Open settings on mid-publish 401 and align popup/background copy ([#6020](https://github.com/open-artifacts-ai/open-artifacts/issues/6020)) ([788303d](https://github.com/open-artifacts-ai/open-artifacts/commit/788303d72a8a57279cba5ff5f39e91ff4e5bb218))
* **flags:** remove overdue GA flags comments.ask_cards_v2 and asks.phase2 ([#5510](https://github.com/open-artifacts-ai/open-artifacts/issues/5510)) ([0748677](https://github.com/open-artifacts-ai/open-artifacts/commit/07486772a6eaeb8ec820ec8e838784bb5b89e20e))
* **flags:** remove overdue GA flags docs.suggesting_and_ask_bar and library.header_v2 ([#5525](https://github.com/open-artifacts-ai/open-artifacts/issues/5525)) ([89624b5](https://github.com/open-artifacts-ai/open-artifacts/commit/89624b5d2c8551b78282a6015c7b7c39f39e457c))
* **flags:** remove overdue GA flags inbox.search_v2 and folders.enabled ([#5542](https://github.com/open-artifacts-ai/open-artifacts/issues/5542)) ([033b14c](https://github.com/open-artifacts-ai/open-artifacts/commit/033b14c1cc1dda42384ef8790604f86bbc5a8b2e))
* **flags:** retire 6 Dec 21 soaked GA feature flags (Batch 1 of [#5334](https://github.com/open-artifacts-ai/open-artifacts/issues/5334)) ([#5740](https://github.com/open-artifacts-ai/open-artifacts/issues/5740)) ([a66466e](https://github.com/open-artifacts-ai/open-artifacts/commit/a66466eb6b4049a609dc755e46b3ab84a3c91e92))
* **flags:** retire soaked analytics.onboarding flag ([#5083](https://github.com/open-artifacts-ai/open-artifacts/issues/5083)) ([#5877](https://github.com/open-artifacts-ai/open-artifacts/issues/5877)) ([eca6354](https://github.com/open-artifacts-ai/open-artifacts/commit/eca6354b648eb4c0093216214e697857875114c6))
* **flags:** retire soaked comments.reaction_cards flag ([#5109](https://github.com/open-artifacts-ai/open-artifacts/issues/5109)) ([#5908](https://github.com/open-artifacts-ai/open-artifacts/issues/5908)) ([75a46db](https://github.com/open-artifacts-ai/open-artifacts/commit/75a46dbcd357268d797c1b2468e192ba2340908c))
* **flags:** retire soaked memory.enabled flag ([#5103](https://github.com/open-artifacts-ai/open-artifacts/issues/5103)) ([#5896](https://github.com/open-artifacts-ai/open-artifacts/issues/5896)) ([393b3c0](https://github.com/open-artifacts-ai/open-artifacts/commit/393b3c0d38ae0fed14306ced80e32c7466aa7f2c))
* **flags:** retire soaked slides.live_present and mobile.native_actions flags ([#5334](https://github.com/open-artifacts-ai/open-artifacts/issues/5334), [#5307](https://github.com/open-artifacts-ai/open-artifacts/issues/5307)) ([#6036](https://github.com/open-artifacts-ai/open-artifacts/issues/6036)) ([2ececd0](https://github.com/open-artifacts-ai/open-artifacts/commit/2ececd0bfcf8bcf8c7b93d79b473fe5d4d7347da))
* **flags:** retire soaked viewer.top_nav_v2 and share.panel_v2 flags ([#4799](https://github.com/open-artifacts-ai/open-artifacts/issues/4799), [#4802](https://github.com/open-artifacts-ai/open-artifacts/issues/4802)) ([#5755](https://github.com/open-artifacts-ai/open-artifacts/issues/5755)) ([5332248](https://github.com/open-artifacts-ai/open-artifacts/commit/5332248e57f39aa9d0987b7422b5d9eb1f988260))
* **flags:** retire superseded app.stale_tab_reload flag ([#5833](https://github.com/open-artifacts-ai/open-artifacts/issues/5833)) ([#5834](https://github.com/open-artifacts-ai/open-artifacts/issues/5834)) ([517307d](https://github.com/open-artifacts-ai/open-artifacts/commit/517307dc075f2e802f7b2bb9027e2a63f2ec5c59))
* **inbox:** compact mobile bulk bar to one row with 28px faces ([#5581](https://github.com/open-artifacts-ai/open-artifacts/issues/5581)) ([#5591](https://github.com/open-artifacts-ai/open-artifacts/issues/5591)) ([1f449bf](https://github.com/open-artifacts-ai/open-artifacts/commit/1f449bf5a06d0647942b0e6bb5a85977302ddf54))
* **inbox:** group Updates by thread and clear sibling unread entries on read ([#6094](https://github.com/open-artifacts-ai/open-artifacts/issues/6094)) ([#6110](https://github.com/open-artifacts-ai/open-artifacts/issues/6110)) ([bd87b04](https://github.com/open-artifacts-ai/open-artifacts/commit/bd87b04cda5472ac60154fb465f0335bdc1952ed))
* **ios:** add one-tap Notify toggle in composer to opt out of @Assistant ([#5657](https://github.com/open-artifacts-ai/open-artifacts/issues/5657)) ([5b49ecf](https://github.com/open-artifacts-ai/open-artifacts/commit/5b49ecf220836267f5732d367633030b3298c1f6)), closes [#5649](https://github.com/open-artifacts-ai/open-artifacts/issues/5649)
* **ios:** align Share Extension and demo to approved tall-sheet fallback ([#6010](https://github.com/open-artifacts-ai/open-artifacts/issues/6010)) ([#6021](https://github.com/open-artifacts-ai/open-artifacts/issues/6021)) ([d134eab](https://github.com/open-artifacts-ai/open-artifacts/commit/d134eab5000a67f8f4b0b993fdb619adff1216a0))
* **ios:** align share sheet, Inbox, voice comment, and Settings with designs ([#5985](https://github.com/open-artifacts-ai/open-artifacts/issues/5985)) ([#5990](https://github.com/open-artifacts-ai/open-artifacts/issues/5990)) ([63e6f57](https://github.com/open-artifacts-ai/open-artifacts/commit/63e6f574acb825d54708f1a52b7dd453e9d3ad52))
* **ios:** support notifyPageAgent opt-out and thread agent mute in OpenArtifactsCore ([#5651](https://github.com/open-artifacts-ai/open-artifacts/issues/5651)) ([b982b5a](https://github.com/open-artifacts-ai/open-artifacts/commit/b982b5a30373c442959121d59028563fea384480)), closes [#5649](https://github.com/open-artifacts-ai/open-artifacts/issues/5649)
* **landing:** show Download in nav/footer and quiet Download Desktop on phones and Linux ([#5886](https://github.com/open-artifacts-ai/open-artifacts/issues/5886)) ([900b099](https://github.com/open-artifacts-ai/open-artifacts/commit/900b099fa091241271f48961e159578ccc0a7841))
* **library-assistant:** auto-grow composer, attachments below, inline @Name reply ([#6078](https://github.com/open-artifacts-ai/open-artifacts/issues/6078)) ([#6097](https://github.com/open-artifacts-ai/open-artifacts/issues/6097)) ([f20ce32](https://github.com/open-artifacts-ai/open-artifacts/commit/f20ce3250b8c487943b0bde50168580e17f7897e))
* **library:** add @-mention autocomplete menu to Library @Assistant composer ([#6148](https://github.com/open-artifacts-ai/open-artifacts/issues/6148)) ([#6149](https://github.com/open-artifacts-ai/open-artifacts/issues/6149)) ([063484f](https://github.com/open-artifacts-ai/open-artifacts/commit/063484f9b8016aaf66407e473e637a73387aef0c))
* **library:** keep @Assistant header and message box in view in short windows ([#6003](https://github.com/open-artifacts-ai/open-artifacts/issues/6003)) ([#6005](https://github.com/open-artifacts-ai/open-artifacts/issues/6005)) ([d33a421](https://github.com/open-artifacts-ai/open-artifacts/commit/d33a421c82c2fb768693ec5ab0084320265f20b5))
* **library:** keep empty-library starter chips visible until send and reconcile FirstRunQuest ([#6090](https://github.com/open-artifacts-ai/open-artifacts/issues/6090)) ([#6125](https://github.com/open-artifacts-ai/open-artifacts/issues/6125)) ([054be38](https://github.com/open-artifacts-ai/open-artifacts/commit/054be3801b3dc2e45f5a1dcb353f10b7227d96a7))
* **library:** lift the Assistant panel above the phone keyboard ([#5709](https://github.com/open-artifacts-ai/open-artifacts/issues/5709)) ([#5736](https://github.com/open-artifacts-ai/open-artifacts/issues/5736)) ([037098a](https://github.com/open-artifacts-ai/open-artifacts/commit/037098adba8cd88b8d913e3a6e90c95eafe839da))
* **library:** remove 'Pause border' button from @Assistant panel header ([#5836](https://github.com/open-artifacts-ai/open-artifacts/issues/5836)) ([121e671](https://github.com/open-artifacts-ai/open-artifacts/commit/121e671c9cab2550016ac66910ac61afa925f263))
* **mcp:** add typed fileEntries, uploadId, and presenterNotesEntries to publish_artifact ([#6133](https://github.com/open-artifacts-ai/open-artifacts/issues/6133)) ([87df049](https://github.com/open-artifacts-ai/open-artifacts/commit/87df049784f39c30a7d2ca15a359196a0a58b903))
* **mcp:** describe valid settings operations and proposal targets ([#5906](https://github.com/open-artifacts-ai/open-artifacts/issues/5906)) ([80ad1c6](https://github.com/open-artifacts-ai/open-artifacts/commit/80ad1c60fbde0533e75c75c67cdb197ce8b7c995))
* **mcp:** preserve negotiated 2025-03-26 protocol fallback without version header ([#3521](https://github.com/open-artifacts-ai/open-artifacts/issues/3521)) ([#5941](https://github.com/open-artifacts-ai/open-artifacts/issues/5941)) ([c22b669](https://github.com/open-artifacts-ai/open-artifacts/commit/c22b669d0e44092573cffbe55c087237a9bca15c))
* **mcp:** raise get_artifact slice limit to 5 MB with downloadUrl hint ([#5848](https://github.com/open-artifacts-ai/open-artifacts/issues/5848)) ([c1e17a8](https://github.com/open-artifacts-ai/open-artifacts/commit/c1e17a8756345bd1368caed9b3ae08f83bd96ef5))
* **mobile:** keep Comments sheet and reply composer above iOS keyboard on viewport snap-back ([#5659](https://github.com/open-artifacts-ai/open-artifacts/issues/5659)) ([91b482c](https://github.com/open-artifacts-ai/open-artifacts/commit/91b482cf52b22855298e72acfc3b4ea17d3a5d5f))
* **notifications:** backfill interrupt and stop using needs_you_browser ([#3687](https://github.com/open-artifacts-ai/open-artifacts/issues/3687) step 1) ([#5930](https://github.com/open-artifacts-ai/open-artifacts/issues/5930)) ([0fc0eef](https://github.com/open-artifacts-ai/open-artifacts/commit/0fc0eefca9d524ce10208e97baaf359bf8969a4f))
* **onboarding:** keep guest DisplayNamePrompt, prevent wizard shell unmount race, and update T19 fixtures ([#6165](https://github.com/open-artifacts-ai/open-artifacts/issues/6165)) ([#6176](https://github.com/open-artifacts-ai/open-artifacts/issues/6176)) ([fde6b6e](https://github.com/open-artifacts-ai/open-artifacts/commit/fde6b6ec901599b0bd10cd3d37b2104060122ddd))
* **qa:** avoid pipefail SIGPIPE in tart_vm_exists and grep -q pipes ([#6075](https://github.com/open-artifacts-ai/open-artifacts/issues/6075)) ([a27048c](https://github.com/open-artifacts-ai/open-artifacts/commit/a27048cc997e7e19d048bc69a616828c4e942980))
* **qa:** paginate tart --fetch-latest releases and diagnose init-golden CLT ([#6103](https://github.com/open-artifacts-ai/open-artifacts/issues/6103)) ([#6115](https://github.com/open-artifacts-ai/open-artifacts/issues/6115)) ([11182ae](https://github.com/open-artifacts-ai/open-artifacts/commit/11182ae387087a30ef903437d62536033f356ae6))
* **release:** align version files with latest released tag v0.651.0 ([#5873](https://github.com/open-artifacts-ai/open-artifacts/issues/5873)) ([c8cafd1](https://github.com/open-artifacts-ai/open-artifacts/commit/c8cafd1b31f1433ffdd4f76acc4cfc1dde16aa63))
* **release:** align version files with latest released tag v0.690.0 ([#6085](https://github.com/open-artifacts-ai/open-artifacts/issues/6085)) ([0b1ec48](https://github.com/open-artifacts-ai/open-artifacts/commit/0b1ec48ac36e4f1af0e953dc33ee5b4499ea7d61))
* **release:** retry refused uploads and let later releases prove alerts ([#5627](https://github.com/open-artifacts-ai/open-artifacts/issues/5627)) ([e2da628](https://github.com/open-artifacts-ai/open-artifacts/commit/e2da628c7c87999cf915c28f87441cd21ae13087))
* **search:** cache immutable self-hosted D1 vectors in isolate and overlap ACL IDs with reserve ([#5706](https://github.com/open-artifacts-ai/open-artifacts/issues/5706)) ([#5995](https://github.com/open-artifacts-ai/open-artifacts/issues/5995)) ([2927856](https://github.com/open-artifacts-ai/open-artifacts/commit/292785636cccba974195e4dc0ab8986138e4bdad))
* **search:** parallelize D1 candidate prefetch with embed and add per-stage timeout timings ([#5706](https://github.com/open-artifacts-ai/open-artifacts/issues/5706)) ([#5987](https://github.com/open-artifacts-ai/open-artifacts/issues/5987)) ([f052bda](https://github.com/open-artifacts-ai/open-artifacts/commit/f052bdaa743ea9ce0af93d2bb2f873020ad42afb))
* **search:** resolve end-to-end semantic Library search gaps ([#5706](https://github.com/open-artifacts-ai/open-artifacts/issues/5706)) ([#5980](https://github.com/open-artifacts-ai/open-artifacts/issues/5980)) ([20a3c59](https://github.com/open-artifacts-ai/open-artifacts/commit/20a3c59dac1d9d93f967ac9264b86e8f7ac9656a))
* **server:** cap Vectorize deleteByIds calls at 100 IDs (code 40007) ([#6080](https://github.com/open-artifacts-ai/open-artifacts/issues/6080)) ([70e50f4](https://github.com/open-artifacts-ai/open-artifacts/commit/70e50f4df79d858e4feea1b5b6411d9e42fdba4a))
* **server:** defer heavy top-level Worker startup work to fix code 10021 ([#5899](https://github.com/open-artifacts-ai/open-artifacts/issues/5899)) ([#5904](https://github.com/open-artifacts-ai/open-artifacts/issues/5904)) ([b7b50ea](https://github.com/open-artifacts-ai/open-artifacts/commit/b7b50eadcf719ce2518e47ffed681542f8ab0346))
* **shortcuts:** use Cmd+P only for print on macOS ([#6164](https://github.com/open-artifacts-ai/open-artifacts/issues/6164)) ([#6186](https://github.com/open-artifacts-ai/open-artifacts/issues/6186)) ([6366f9f](https://github.com/open-artifacts-ai/open-artifacts/commit/6366f9f175465b11872acad02a9130cb8d4c65c1))
* **slides:** fix presenter blank-screen sync and close-cleanup race ([#6158](https://github.com/open-artifacts-ai/open-artifacts/issues/6158)) ([4210d25](https://github.com/open-artifacts-ai/open-artifacts/commit/4210d25d49794af2572a7dcbe67ac967de766c14))
* **slides:** wait for inline-edit flush before starting live broadcast ([#6081](https://github.com/open-artifacts-ai/open-artifacts/issues/6081)) ([fd4723d](https://github.com/open-artifacts-ai/open-artifacts/commit/fd4723d4571b829239a7535713ed391f65a5e410))
* **ui:** sweep remaining 36-44px mobile button inflations and add CI guardrail ([#5589](https://github.com/open-artifacts-ai/open-artifacts/issues/5589)) ([#5598](https://github.com/open-artifacts-ai/open-artifacts/issues/5598)) ([2acf098](https://github.com/open-artifacts-ai/open-artifacts/commit/2acf0985f28aa850f6f1122073976ffa939f99b9))
* **viewer:** dismiss the viewer popover with a press on the artifact ([#5688](https://github.com/open-artifacts-ai/open-artifacts/issues/5688)) ([#5695](https://github.com/open-artifacts-ai/open-artifacts/issues/5695)) ([40beefb](https://github.com/open-artifacts-ai/open-artifacts/commit/40beefb45d52b364909cffe616eae35df424c2c1))
* **viewer:** let an untouched Slides deck reload, hold Reload only for unsaved edits ([#5685](https://github.com/open-artifacts-ai/open-artifacts/issues/5685)) ([#5693](https://github.com/open-artifacts-ai/open-artifacts/issues/5693)) ([59f7b1d](https://github.com/open-artifacts-ai/open-artifacts/commit/59f7b1d028e75af346801ff58634171d96518e38))
* **viewer:** the phone Comments scrim can no longer outlive its sheet ([#3053](https://github.com/open-artifacts-ai/open-artifacts/issues/3053)) ([#5858](https://github.com/open-artifacts-ai/open-artifacts/issues/5858)) ([1b85a86](https://github.com/open-artifacts-ai/open-artifacts/commit/1b85a867953b243b77ac73b90203042875a1a8d1))
* **viewer:** use warning-border token on open Ask cards in flat right shelf ([#4780](https://github.com/open-artifacts-ai/open-artifacts/issues/4780)) ([#5894](https://github.com/open-artifacts-ai/open-artifacts/issues/5894)) ([207b81d](https://github.com/open-artifacts-ai/open-artifacts/commit/207b81d36cb150c0c47eb92d3770261348fe8092))
* **xshare:** preserve stored artifact title on share revoke ([#5880](https://github.com/open-artifacts-ai/open-artifacts/issues/5880)) ([1ce4c4f](https://github.com/open-artifacts-ai/open-artifacts/commit/1ce4c4f95fd8ab1492896a69769cdd8ff467e7e8))

## [0.706.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.705.2...v0.706.0) (2026-12-31)


### Features

* **docs:** consolidate Doc image Alt and Caption into a single Caption field ([#6166](https://github.com/open-artifacts-ai/open-artifacts/issues/6166)) ([#6184](https://github.com/open-artifacts-ai/open-artifacts/issues/6184)) ([7783b55](https://github.com/open-artifacts-ai/open-artifacts/commit/7783b55c58e4e0a01c455edd03812b594abfeee7))


### Bug Fixes

* **ai:** distinguish unreadable Docs from edit access refusals ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429), [#6170](https://github.com/open-artifacts-ai/open-artifacts/issues/6170)) ([#6187](https://github.com/open-artifacts-ai/open-artifacts/issues/6187)) ([7e02b40](https://github.com/open-artifacts-ai/open-artifacts/commit/7e02b402bfd64afa01072dca4363dc9648e6b953))

## [0.705.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.705.1...v0.705.2) (2026-12-31)


### Bug Fixes

* **auth:** bootstrap OWNER_EMAIL as owner during email-code sign-in ([#6172](https://github.com/open-artifacts-ai/open-artifacts/issues/6172)) ([#6182](https://github.com/open-artifacts-ai/open-artifacts/issues/6182)) ([a9d8382](https://github.com/open-artifacts-ai/open-artifacts/commit/a9d838240e1e20661fb257eeefe139f6a7ee78ae))
* **docs:** fix Tiptap/doc-schema Yjs parity, recover hashed code marks, and add structured UNREADABLE diagnostics (Refs [#6170](https://github.com/open-artifacts-ai/open-artifacts/issues/6170)) ([#6180](https://github.com/open-artifacts-ai/open-artifacts/issues/6180)) ([6e4cec3](https://github.com/open-artifacts-ai/open-artifacts/commit/6e4cec3b14bcfec598e8bbffcef3d28089ff1474))

## [0.705.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.705.0...v0.705.1) (2026-12-31)


### Bug Fixes

* **docs:** clicking an inline Ask highlight opens Comments sidebar instead of floating ask overlay ([#6178](https://github.com/open-artifacts-ai/open-artifacts/issues/6178)) ([a2fc97b](https://github.com/open-artifacts-ai/open-artifacts/commit/a2fc97bd63776c4edb54b18914e443c0ff3d0330))

## [0.705.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.704.0...v0.705.0) (2026-12-31)


### Features

* **docs:** preserve Markdown images and YAML frontmatter on Doc import ([#6161](https://github.com/open-artifacts-ai/open-artifacts/issues/6161)) ([#6168](https://github.com/open-artifacts-ai/open-artifacts/issues/6168)) ([00a65fb](https://github.com/open-artifacts-ai/open-artifacts/commit/00a65fbd514063951ce5f9e462815aca7ed465b8))

## [0.704.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.703.0...v0.704.0) (2026-12-31)


### Features

* **docs:** syntax highlighting, Copy button, and toolbar insertion for fenced code blocks ([#6159](https://github.com/open-artifacts-ai/open-artifacts/issues/6159)) ([#6169](https://github.com/open-artifacts-ai/open-artifacts/issues/6169)) ([092897e](https://github.com/open-artifacts-ai/open-artifacts/commit/092897e48284b5102f9064e85507739e100a4815))


### Bug Fixes

* **onboarding:** keep guest DisplayNamePrompt, prevent wizard shell unmount race, and update T19 fixtures ([#6165](https://github.com/open-artifacts-ai/open-artifacts/issues/6165)) ([#6176](https://github.com/open-artifacts-ai/open-artifacts/issues/6176)) ([fde6b6e](https://github.com/open-artifacts-ai/open-artifacts/commit/fde6b6ec901599b0bd10cd3d37b2104060122ddd))

## [0.703.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.702.3...v0.703.0) (2026-12-31)


### Features

* **ai,connectors:** support personal connector elicitations and write approvals in Library thread ([#6139](https://github.com/open-artifacts-ai/open-artifacts/issues/6139)) ([#6167](https://github.com/open-artifacts-ai/open-artifacts/issues/6167)) ([4074e17](https://github.com/open-artifacts-ai/open-artifacts/commit/4074e17f9a95e22e1b297b2703196d08197f48d8))

## [0.702.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.702.2...v0.702.3) (2026-12-31)


### Bug Fixes

* **slides:** fix presenter blank-screen sync and close-cleanup race ([#6158](https://github.com/open-artifacts-ai/open-artifacts/issues/6158)) ([4210d25](https://github.com/open-artifacts-ai/open-artifacts/commit/4210d25d49794af2572a7dcbe67ac967de766c14))

## [0.702.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.702.1...v0.702.2) (2026-12-31)


### Bug Fixes

* **library:** add @-mention autocomplete menu to Library @Assistant composer ([#6148](https://github.com/open-artifacts-ai/open-artifacts/issues/6148)) ([#6149](https://github.com/open-artifacts-ai/open-artifacts/issues/6149)) ([063484f](https://github.com/open-artifacts-ai/open-artifacts/commit/063484f9b8016aaf66407e473e637a73387aef0c))

## [0.702.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.702.0...v0.702.1) (2026-12-31)


### Bug Fixes

* **doc-ops,mcp,ai:** allow edit_doc and @Assistant to delete or replace tables by tableIndex ([#6152](https://github.com/open-artifacts-ai/open-artifacts/issues/6152)) ([85403cb](https://github.com/open-artifacts-ai/open-artifacts/commit/85403cba8f49870b5134c20e9e38d0eea4fa0d1a))

## [0.702.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.701.0...v0.702.0) (2026-12-31)


### Features

* **onboarding:** 5-screen new-user onboarding wizard UI & Desktop Screen 4 integration ([#6109](https://github.com/open-artifacts-ai/open-artifacts/issues/6109) Slice 2) ([#6146](https://github.com/open-artifacts-ai/open-artifacts/issues/6146)) ([2c456d2](https://github.com/open-artifacts-ai/open-artifacts/commit/2c456d25024b65e72efcabdb63a061cecd076b3a))

## [0.701.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.700.0...v0.701.0) (2026-12-31)


### Features

* **ai:** unlock hosted Assistant frontier models behind ai.frontier_models (Refs [#6142](https://github.com/open-artifacts-ai/open-artifacts/issues/6142)) ([#6144](https://github.com/open-artifacts-ai/open-artifacts/issues/6144)) ([e0adf6c](https://github.com/open-artifacts-ai/open-artifacts/commit/e0adf6cd1520fcbef6ee5aa990f6b8cab4d28f8a))

## [0.700.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.699.0...v0.700.0) (2026-12-31)


### Features

* **docs:** full white light-mode canvas and surface contrast polish ([#6129](https://github.com/open-artifacts-ai/open-artifacts/issues/6129)) ([#6137](https://github.com/open-artifacts-ai/open-artifacts/issues/6137)) ([24d7a6a](https://github.com/open-artifacts-ai/open-artifacts/commit/24d7a6a2e92d2458a218e34d6a4f836f51d72961))


### Bug Fixes

* **assistant:** move Save identity bar under Handle & Avatar and fix end-to-end [@mention](https://github.com/mention) propagation ([#6138](https://github.com/open-artifacts-ai/open-artifacts/issues/6138)) ([#6140](https://github.com/open-artifacts-ai/open-artifacts/issues/6140)) ([bdf4d87](https://github.com/open-artifacts-ai/open-artifacts/commit/bdf4d8719783a6b2b086eab827994a998af1c7fa))

## [0.699.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.698.1...v0.699.0) (2026-12-31)


### Features

* **onboarding:** 5-screen onboarding wizard backend, migration, flag & starter Ask API ([#6109](https://github.com/open-artifacts-ai/open-artifacts/issues/6109) Slice 1) ([#6136](https://github.com/open-artifacts-ai/open-artifacts/issues/6136)) ([3e2a23f](https://github.com/open-artifacts-ai/open-artifacts/commit/3e2a23fbcf3aaf9749acc02c2bfa971855c01433))

## [0.698.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.698.0...v0.698.1) (2026-12-30)


### Bug Fixes

* **mcp:** add typed fileEntries, uploadId, and presenterNotesEntries to publish_artifact ([#6133](https://github.com/open-artifacts-ai/open-artifacts/issues/6133)) ([87df049](https://github.com/open-artifacts-ai/open-artifacts/commit/87df049784f39c30a7d2ca15a359196a0a58b903))

## [0.698.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.697.0...v0.698.0) (2026-12-30)


### Features

* **docs:** editable tables and full GFM editor UI (Slice 2, [#6117](https://github.com/open-artifacts-ai/open-artifacts/issues/6117)) ([#6128](https://github.com/open-artifacts-ai/open-artifacts/issues/6128)) ([2bf396f](https://github.com/open-artifacts-ai/open-artifacts/commit/2bf396f891ea73fe00dacfcb48cdf68cde4cf1c8))

## [0.697.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.696.0...v0.697.0) (2026-12-30)


### Features

* **assistant:** add per-member Assistant handle and avatar UI ([#6108](https://github.com/open-artifacts-ai/open-artifacts/issues/6108)) ([#6121](https://github.com/open-artifacts-ai/open-artifacts/issues/6121)) ([c0d87f3](https://github.com/open-artifacts-ai/open-artifacts/commit/c0d87f30c97534ad952d1659648c4fdd69119508))
* **comments,render:** full GFM tables, lists, strikethrough, and alerts ([#6118](https://github.com/open-artifacts-ai/open-artifacts/issues/6118)) ([#6124](https://github.com/open-artifacts-ai/open-artifacts/issues/6124)) ([3479e3a](https://github.com/open-artifacts-ai/open-artifacts/commit/3479e3ad22d938db8626640d59e9875809a694bd))
* **desktop:** branded macOS .dmg installer window layout ([#6099](https://github.com/open-artifacts-ai/open-artifacts/issues/6099)) ([#6120](https://github.com/open-artifacts-ai/open-artifacts/issues/6120)) ([e65c7c0](https://github.com/open-artifacts-ai/open-artifacts/commit/e65c7c096f97c4a595ee59557fb3a845c0849ffb))
* **doc-schema:** add full GFM and table schema + lossless Markdown round-trip (Slice 1, [#6117](https://github.com/open-artifacts-ai/open-artifacts/issues/6117)) ([#6123](https://github.com/open-artifacts-ai/open-artifacts/issues/6123)) ([bba34dc](https://github.com/open-artifacts-ai/open-artifacts/commit/bba34dca019d8e72142070501dc13736f89d8145))


### Bug Fixes

* **library:** keep empty-library starter chips visible until send and reconcile FirstRunQuest ([#6090](https://github.com/open-artifacts-ai/open-artifacts/issues/6090)) ([#6125](https://github.com/open-artifacts-ai/open-artifacts/issues/6125)) ([054be38](https://github.com/open-artifacts-ai/open-artifacts/commit/054be3801b3dc2e45f5a1dcb353f10b7227d96a7))

## [0.696.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.695.1...v0.696.0) (2026-12-30)


### Features

* **landing:** replace Hero 'Try the demo' with 'Open in your browser' ([#6098](https://github.com/open-artifacts-ai/open-artifacts/issues/6098)) ([#6119](https://github.com/open-artifacts-ai/open-artifacts/issues/6119)) ([efc600d](https://github.com/open-artifacts-ai/open-artifacts/commit/efc600d075a0ce5480e680389f15cfb658584a4b))

## [0.695.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.695.0...v0.695.1) (2026-12-30)


### Bug Fixes

* **desktop:** resolve bare workspace slugs to staging domain when OA_DESKTOP_ENV=staging ([#6102](https://github.com/open-artifacts-ai/open-artifacts/issues/6102)) ([#6114](https://github.com/open-artifacts-ai/open-artifacts/issues/6114)) ([727d8da](https://github.com/open-artifacts-ai/open-artifacts/commit/727d8da2a5784fbcba41bb2b073ae9cd72ef3352))
* **qa:** paginate tart --fetch-latest releases and diagnose init-golden CLT ([#6103](https://github.com/open-artifacts-ai/open-artifacts/issues/6103)) ([#6115](https://github.com/open-artifacts-ai/open-artifacts/issues/6115)) ([11182ae](https://github.com/open-artifacts-ai/open-artifacts/commit/11182ae387087a30ef903437d62536033f356ae6))

## [0.695.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.694.0...v0.695.0) (2026-12-30)


### Features

* **assistant:** add per-member assistant handle and avatar backend ([#6108](https://github.com/open-artifacts-ai/open-artifacts/issues/6108) Slice 1) ([#6111](https://github.com/open-artifacts-ai/open-artifacts/issues/6111)) ([26e0739](https://github.com/open-artifacts-ai/open-artifacts/commit/26e0739bb298d579d1d0a8dd82580bd360a49fe0))
* **settings:** AI Apps & Tokens tab, unified Connected apps, and consolidated stream tokens ([#6106](https://github.com/open-artifacts-ai/open-artifacts/issues/6106), [#6107](https://github.com/open-artifacts-ai/open-artifacts/issues/6107)) ([#6112](https://github.com/open-artifacts-ai/open-artifacts/issues/6112)) ([a8fe88a](https://github.com/open-artifacts-ai/open-artifacts/commit/a8fe88a9d1e15a8762db1d7304c324b12a3e8c37))


### Bug Fixes

* **docs:** log 1007 bad_frame errors and recover doc sync cleanly ([#6089](https://github.com/open-artifacts-ai/open-artifacts/issues/6089)) ([#6096](https://github.com/open-artifacts-ai/open-artifacts/issues/6096)) ([0d4bb89](https://github.com/open-artifacts-ai/open-artifacts/commit/0d4bb89dc53e00679b468886cd336070ef3fd6d4))

## [0.694.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.693.1...v0.694.0) (2026-12-30)


### Features

* **desktop,auth:** auto-redirect back to Desktop app after browser sign-in ([#6091](https://github.com/open-artifacts-ai/open-artifacts/issues/6091)) ([#6095](https://github.com/open-artifacts-ai/open-artifacts/issues/6095)) ([f264197](https://github.com/open-artifacts-ai/open-artifacts/commit/f264197afbc3644cec71223b380c67d9c3287a15))


### Bug Fixes

* **inbox:** group Updates by thread and clear sibling unread entries on read ([#6094](https://github.com/open-artifacts-ai/open-artifacts/issues/6094)) ([#6110](https://github.com/open-artifacts-ai/open-artifacts/issues/6110)) ([bd87b04](https://github.com/open-artifacts-ai/open-artifacts/commit/bd87b04cda5472ac60154fb465f0335bdc1952ed))

## [0.693.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.693.0...v0.693.1) (2026-12-29)


### Bug Fixes

* **library-assistant:** auto-grow composer, attachments below, inline @Name reply ([#6078](https://github.com/open-artifacts-ai/open-artifacts/issues/6078)) ([#6097](https://github.com/open-artifacts-ai/open-artifacts/issues/6097)) ([f20ce32](https://github.com/open-artifacts-ai/open-artifacts/commit/f20ce3250b8c487943b0bde50168580e17f7897e))

## [0.693.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.692.0...v0.693.0) (2026-12-29)


### Features

* **ai:** accept five pictures in a Library message ([#6078](https://github.com/open-artifacts-ai/open-artifacts/issues/6078) server) ([#6093](https://github.com/open-artifacts-ai/open-artifacts/issues/6093)) ([1a870ab](https://github.com/open-artifacts-ai/open-artifacts/commit/1a870ab6cc0afc8ffee8d78dfac6944c6aac9a3b))

## [0.692.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.691.0...v0.692.0) (2026-12-29)


### Features

* **auth:** add hosted auth-broker transport for GitHub, Microsoft, and Apple sign-in ([#3087](https://github.com/open-artifacts-ai/open-artifacts/issues/3087)) ([#6072](https://github.com/open-artifacts-ai/open-artifacts/issues/6072)) ([2413935](https://github.com/open-artifacts-ai/open-artifacts/commit/2413935c85dcbba139963fab9052fa25cd149aac))

## [0.691.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.690.0...v0.691.0) (2026-12-29)


### Features

* **settings:** redesign Plan & Invites to mirror landing pricing and remove ← Workspace ([#6077](https://github.com/open-artifacts-ai/open-artifacts/issues/6077)) ([#6079](https://github.com/open-artifacts-ai/open-artifacts/issues/6079)) ([6502e20](https://github.com/open-artifacts-ai/open-artifacts/commit/6502e20b48c4c8bcbd705a3cd228897e856585d4))


### Bug Fixes

* **comments:** sort notes, unplaced, and orphans newest-first and scroll submitted comments into view ([#6070](https://github.com/open-artifacts-ai/open-artifacts/issues/6070)) ([1652142](https://github.com/open-artifacts-ai/open-artifacts/commit/1652142f0d1ada66a189aeb1a83775ba336a95f9))
* **dashboard:** quiet background useViewerPin errors, dedupe toasts, and clarify copy ([#6071](https://github.com/open-artifacts-ai/open-artifacts/issues/6071)) ([#6073](https://github.com/open-artifacts-ai/open-artifacts/issues/6073)) ([c53a699](https://github.com/open-artifacts-ai/open-artifacts/commit/c53a6994dd1e49eacaeff3fde39e172f78e72078))
* **qa:** avoid pipefail SIGPIPE in tart_vm_exists and grep -q pipes ([#6075](https://github.com/open-artifacts-ai/open-artifacts/issues/6075)) ([a27048c](https://github.com/open-artifacts-ai/open-artifacts/commit/a27048cc997e7e19d048bc69a616828c4e942980))
* **release:** align version files with latest released tag v0.690.0 ([#6085](https://github.com/open-artifacts-ai/open-artifacts/issues/6085)) ([0b1ec48](https://github.com/open-artifacts-ai/open-artifacts/commit/0b1ec48ac36e4f1af0e953dc33ee5b4499ea7d61))
* **server:** cap Vectorize deleteByIds calls at 100 IDs (code 40007) ([#6080](https://github.com/open-artifacts-ai/open-artifacts/issues/6080)) ([70e50f4](https://github.com/open-artifacts-ai/open-artifacts/commit/70e50f4df79d858e4feea1b5b6411d9e42fdba4a))
* **slides:** wait for inline-edit flush before starting live broadcast ([#6081](https://github.com/open-artifacts-ai/open-artifacts/issues/6081)) ([fd4723d](https://github.com/open-artifacts-ai/open-artifacts/commit/fd4723d4571b829239a7535713ed391f65a5e410))

## [0.690.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.689.0...v0.690.0) (2026-12-28)


### Features

* **connectors:** add Google Drive, Gmail, and Google Calendar presets (Refs [#6066](https://github.com/open-artifacts-ai/open-artifacts/issues/6066)) ([#6069](https://github.com/open-artifacts-ai/open-artifacts/issues/6069)) ([37b67a0](https://github.com/open-artifacts-ai/open-artifacts/commit/37b67a0e629af70bd13fc87964577685b642757e))

## [0.689.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.688.0...v0.689.0) (2026-12-28)


### Features

* **desktop,qa:** Tart macOS staging QA runner, Desktop staging signup override, and staging workspace reset ([#6065](https://github.com/open-artifacts-ai/open-artifacts/issues/6065)) ([#6068](https://github.com/open-artifacts-ai/open-artifacts/issues/6068)) ([c867740](https://github.com/open-artifacts-ai/open-artifacts/commit/c867740b7b5e591b8d5f60ee26373a32d47f7580))

## [0.688.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.687.0...v0.688.0) (2026-12-28)


### Features

* **desktop,landing:** switch Desktop downloads and updater feeds to Cloudflare R2 (Refs [#6052](https://github.com/open-artifacts-ai/open-artifacts/issues/6052)) ([#6063](https://github.com/open-artifacts-ai/open-artifacts/issues/6063)) ([e6f5437](https://github.com/open-artifacts-ai/open-artifacts/commit/e6f5437d12b156c5c653a66e6f6238b6375dfb86))


### Bug Fixes

* **bus-daemon,bus-cli:** resolve .git in pure Node so fresh macOS never prompts for Xcode CLT ([#6057](https://github.com/open-artifacts-ai/open-artifacts/issues/6057)) ([#6059](https://github.com/open-artifacts-ai/open-artifacts/issues/6059)) ([7a7e987](https://github.com/open-artifacts-ai/open-artifacts/commit/7a7e9874798f3989178068ea3d7a6fa302acd61d))

## [0.687.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.686.1...v0.687.0) (2026-12-28)


### Features

* **desktop,infra:** add R2 downloads mirror uploader and multi-origin allowlists (Refs [#6052](https://github.com/open-artifacts-ai/open-artifacts/issues/6052)) ([#6054](https://github.com/open-artifacts-ai/open-artifacts/issues/6054)) ([3298134](https://github.com/open-artifacts-ai/open-artifacts/commit/32981346183ac36e8cf4baa40e1df1f4748715be))

## [0.686.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.686.0...v0.686.1) (2026-12-28)


### Bug Fixes

* **bus:** start the Antigravity watcher as a daemon command ([#6055](https://github.com/open-artifacts-ai/open-artifacts/issues/6055)) ([#6056](https://github.com/open-artifacts-ai/open-artifacts/issues/6056)) ([01b8d7c](https://github.com/open-artifacts-ai/open-artifacts/commit/01b8d7c18a57adb72dd9a6807175f2ae21b60489))

## [0.686.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.685.0...v0.686.0) (2026-12-27)


### Features

* **mcp:** per-user listing & revocation of gateway_grants + clientName propagation ([#6048](https://github.com/open-artifacts-ai/open-artifacts/issues/6048)) ([b3bed35](https://github.com/open-artifacts-ai/open-artifacts/commit/b3bed35be7863decad46025194d9ea36a8ce7c59))
* **server:** add narrow OPTOUT gate and verify SHARING parity on MCP gateway (cloud [#869](https://github.com/open-artifacts-ai/open-artifacts/issues/869)) ([#6047](https://github.com/open-artifacts-ai/open-artifacts/issues/6047)) ([821eba8](https://github.com/open-artifacts-ai/open-artifacts/commit/821eba86b754118d53458ae750c23021de10910e))

## [0.685.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.684.2...v0.685.0) (2026-12-27)


### Features

* **server:** read-only MCP gateway admission preflight (cloud [#869](https://github.com/open-artifacts-ai/open-artifacts/issues/869)) ([#6046](https://github.com/open-artifacts-ai/open-artifacts/issues/6046)) ([114c97b](https://github.com/open-artifacts-ai/open-artifacts/commit/114c97b56c87108b6ca2828ce98557354156ce5e))

## [0.684.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.684.1...v0.684.2) (2026-12-27)


### Bug Fixes

* **ai,library:** route outbound [@mentions](https://github.com/mentions) of named agents from Library composer ([#6043](https://github.com/open-artifacts-ai/open-artifacts/issues/6043)) ([#6044](https://github.com/open-artifacts-ai/open-artifacts/issues/6044)) ([e2df849](https://github.com/open-artifacts-ai/open-artifacts/commit/e2df8497ec7a0514ae02765ee011770c8271632d))

## [0.684.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.684.0...v0.684.1) (2026-12-27)


### Bug Fixes

* **flags:** retire soaked slides.live_present and mobile.native_actions flags ([#5334](https://github.com/open-artifacts-ai/open-artifacts/issues/5334), [#5307](https://github.com/open-artifacts-ai/open-artifacts/issues/5307)) ([#6036](https://github.com/open-artifacts-ai/open-artifacts/issues/6036)) ([2ececd0](https://github.com/open-artifacts-ai/open-artifacts/commit/2ececd0bfcf8bcf8c7b93d79b473fe5d4d7347da))

## [0.684.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.683.0...v0.684.0) (2026-12-27)


### Features

* **dashboard:** sticky morphing top bar for remaining screens & desktop shell ([#4812](https://github.com/open-artifacts-ai/open-artifacts/issues/4812) Slice 2) ([#6039](https://github.com/open-artifacts-ai/open-artifacts/issues/6039)) ([1cec464](https://github.com/open-artifacts-ai/open-artifacts/commit/1cec464f1169d0936bf1ac5e12a4b79dfaf06ae2))

## [0.683.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.682.3...v0.683.0) (2026-12-27)


### Features

* **ai,library:** attach images in Library @Assistant composer ([#6022](https://github.com/open-artifacts-ai/open-artifacts/issues/6022)) ([#6034](https://github.com/open-artifacts-ai/open-artifacts/issues/6034)) ([a628a23](https://github.com/open-artifacts-ai/open-artifacts/commit/a628a23e4e8e48be9d6678449667494a7fc47fc2))

## [0.682.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.682.2...v0.682.3) (2026-12-27)


### Bug Fixes

* **ai,library:** enforce server-side turn timeout and guaranteed settlement on stuck ai.library_thread turns ([#6029](https://github.com/open-artifacts-ai/open-artifacts/issues/6029)) ([#6030](https://github.com/open-artifacts-ai/open-artifacts/issues/6030)) ([980faa9](https://github.com/open-artifacts-ai/open-artifacts/commit/980faa961020df7739cdca2d6718e8bacabd746d))

## [0.682.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.682.1...v0.682.2) (2026-12-27)


### Bug Fixes

* **ai,library:** load persistent @Assistant thread history in background with explicit loading state ([#6028](https://github.com/open-artifacts-ai/open-artifacts/issues/6028)) ([284a4c7](https://github.com/open-artifacts-ai/open-artifacts/commit/284a4c73ed0fdeb7806236fb19e8b5a1ec727819))

## [0.682.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.682.0...v0.682.1) (2026-12-26)


### Bug Fixes

* **ai,library:** always show pending/working indicator on send with stuck/timeout escape hatch ([#6025](https://github.com/open-artifacts-ai/open-artifacts/issues/6025)) ([#6027](https://github.com/open-artifacts-ai/open-artifacts/issues/6027)) ([9609d55](https://github.com/open-artifacts-ai/open-artifacts/commit/9609d55e2e5549125bd875892605c9996c13960d))
* **bus,dashboard:** reconcile live agent/role presence in Library thread sends ([#6024](https://github.com/open-artifacts-ai/open-artifacts/issues/6024)) ([#6026](https://github.com/open-artifacts-ai/open-artifacts/issues/6026)) ([1790e91](https://github.com/open-artifacts-ai/open-artifacts/commit/1790e91d5843e9667bd37b7ba2aba6627fc7c3ce))
* **extension:** show Open settings on mid-publish 401 and align popup/background copy ([#6020](https://github.com/open-artifacts-ai/open-artifacts/issues/6020)) ([788303d](https://github.com/open-artifacts-ai/open-artifacts/commit/788303d72a8a57279cba5ff5f39e91ff4e5bb218))
* **ios:** align Share Extension and demo to approved tall-sheet fallback ([#6010](https://github.com/open-artifacts-ai/open-artifacts/issues/6010)) ([#6021](https://github.com/open-artifacts-ai/open-artifacts/issues/6021)) ([d134eab](https://github.com/open-artifacts-ai/open-artifacts/commit/d134eab5000a67f8f4b0b993fdb619adff1216a0))

## [0.682.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.681.0...v0.682.0) (2026-12-26)


### Features

* **extension:** restyle Options and Publish a folder pages to Studio design ([#6012](https://github.com/open-artifacts-ai/open-artifacts/issues/6012)) ([c903757](https://github.com/open-artifacts-ai/open-artifacts/commit/c903757e3e0482148cddbb95146a882146b24562))


### Bug Fixes

* **ios:** align share sheet, Inbox, voice comment, and Settings with designs ([#5985](https://github.com/open-artifacts-ai/open-artifacts/issues/5985)) ([#5990](https://github.com/open-artifacts-ai/open-artifacts/issues/5990)) ([63e6f57](https://github.com/open-artifacts-ai/open-artifacts/commit/63e6f574acb825d54708f1a52b7dd453e9d3ad52))

## [0.681.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.680.0...v0.681.0) (2026-12-26)


### Features

* **dashboard:** offer the Chrome extension in Save from URL, Settings, + New and ⌘K ([#6011](https://github.com/open-artifacts-ai/open-artifacts/issues/6011)) ([#6014](https://github.com/open-artifacts-ai/open-artifacts/issues/6014)) ([bc1ac6f](https://github.com/open-artifacts-ai/open-artifacts/commit/bc1ac6f49ed479464dd7d168ff1e620e3c7580ab))

## [0.680.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.679.4...v0.680.0) (2026-12-26)


### Features

* **landing:** download Desktop installer directly from hero with architecture dropdown ([#5966](https://github.com/open-artifacts-ai/open-artifacts/issues/5966)) ([#6013](https://github.com/open-artifacts-ai/open-artifacts/issues/6013)) ([abcfc33](https://github.com/open-artifacts-ai/open-artifacts/commit/abcfc33edda27884481e0cb109da0e6d3db3c8ce))

## [0.679.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.679.3...v0.679.4) (2026-12-26)


### Bug Fixes

* **e2e:** handle onboarding.desktop_first in staging joins spec ([#6007](https://github.com/open-artifacts-ai/open-artifacts/issues/6007)) ([d32b007](https://github.com/open-artifacts-ai/open-artifacts/commit/d32b007d0b020866a51da36f9d8ea1b033bc8a97))

## [0.679.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.679.2...v0.679.3) (2026-12-26)


### Bug Fixes

* **library:** keep @Assistant header and message box in view in short windows ([#6003](https://github.com/open-artifacts-ai/open-artifacts/issues/6003)) ([#6005](https://github.com/open-artifacts-ai/open-artifacts/issues/6005)) ([d33a421](https://github.com/open-artifacts-ai/open-artifacts/commit/d33a421c82c2fb768693ec5ab0084320265f20b5))

## [0.679.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.679.1...v0.679.2) (2026-12-26)


### Bug Fixes

* **ai,library:** scroll failed @Assistant message Retry row into view ([#5999](https://github.com/open-artifacts-ai/open-artifacts/issues/5999)) ([#6002](https://github.com/open-artifacts-ai/open-artifacts/issues/6002)) ([3a6bdca](https://github.com/open-artifacts-ai/open-artifacts/commit/3a6bdca3139968aabca2588afd7fda99ea31904d))

## [0.679.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.679.0...v0.679.1) (2026-12-26)


### Bug Fixes

* **e2e:** match 6-digit code copy in staging joins spec ([#6000](https://github.com/open-artifacts-ai/open-artifacts/issues/6000)) ([8a38ed9](https://github.com/open-artifacts-ai/open-artifacts/commit/8a38ed9cd447fec6c8b14532c303e236d5064a65))

## [0.679.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.678.0...v0.679.0) (2026-12-26)


### Features

* **ai,library:** persistent single-thread Library @Assistant UI & Settings erase ([#5948](https://github.com/open-artifacts-ai/open-artifacts/issues/5948) Slice 2) ([#5994](https://github.com/open-artifacts-ai/open-artifacts/issues/5994)) ([97bc2a2](https://github.com/open-artifacts-ai/open-artifacts/commit/97bc2a257c61cd4e0995edc1b6be04799caf467c))

## [0.678.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.677.2...v0.678.0) (2026-12-26)


### Features

* **auth:** add v10 named invite and full no-access screens behind auth.v10_screens ([#5958](https://github.com/open-artifacts-ai/open-artifacts/issues/5958)) ([#5992](https://github.com/open-artifacts-ai/open-artifacts/issues/5992)) ([b912868](https://github.com/open-artifacts-ai/open-artifacts/commit/b9128683070f196de62f5251fe0f3db228beab95))

## [0.677.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.677.1...v0.677.2) (2026-12-26)


### Bug Fixes

* **search:** cache immutable self-hosted D1 vectors in isolate and overlap ACL IDs with reserve ([#5706](https://github.com/open-artifacts-ai/open-artifacts/issues/5706)) ([#5995](https://github.com/open-artifacts-ai/open-artifacts/issues/5995)) ([2927856](https://github.com/open-artifacts-ai/open-artifacts/commit/292785636cccba974195e4dc0ab8986138e4bdad))

## [0.677.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.677.0...v0.677.1) (2026-12-26)


### Bug Fixes

* **ai:** match private Library context prompts to page-only writes ([#5993](https://github.com/open-artifacts-ai/open-artifacts/issues/5993)) ([79f701d](https://github.com/open-artifacts-ai/open-artifacts/commit/79f701d270087de05e32551ccdb98514618fe584))

## [0.677.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.676.1...v0.677.0) (2026-12-26)


### Features

* **ai,library:** persistent single-thread Library @Assistant server, auto-compaction & leak safeguard ([#5948](https://github.com/open-artifacts-ai/open-artifacts/issues/5948) Slice 1) ([#5967](https://github.com/open-artifacts-ai/open-artifacts/issues/5967)) ([5da642a](https://github.com/open-artifacts-ai/open-artifacts/commit/5da642a4acddd6b3cfc632b9eeb04ef08d279411))

## [0.676.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.676.0...v0.676.1) (2026-12-26)


### Bug Fixes

* **search:** parallelize D1 candidate prefetch with embed and add per-stage timeout timings ([#5706](https://github.com/open-artifacts-ai/open-artifacts/issues/5706)) ([#5987](https://github.com/open-artifacts-ai/open-artifacts/issues/5987)) ([f052bda](https://github.com/open-artifacts-ai/open-artifacts/commit/f052bdaa743ea9ce0af93d2bb2f873020ad42afb))

## [0.676.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.675.0...v0.676.0) (2026-12-26)


### Features

* **dashboard:** sticky morphing top bar for Library & Folders behind dashboard.sticky_top_bar ([#4812](https://github.com/open-artifacts-ai/open-artifacts/issues/4812) Slice 1) ([#5982](https://github.com/open-artifacts-ai/open-artifacts/issues/5982)) ([118d27d](https://github.com/open-artifacts-ai/open-artifacts/commit/118d27dee4408fa4aa8850fb64618483affcae63))

## [0.675.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.674.0...v0.675.0) (2026-12-26)


### Features

* **connectors,bus:** add first-class support for Orca.dev ([#5970](https://github.com/open-artifacts-ai/open-artifacts/issues/5970)) ([#5978](https://github.com/open-artifacts-ai/open-artifacts/issues/5978)) ([63c0a00](https://github.com/open-artifacts-ai/open-artifacts/commit/63c0a001cb5680b17560ca9383229deae711f9ff))

## [0.674.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.673.1...v0.674.0) (2026-12-26)


### Features

* **desktop-rune:** Phase 11 cross-platform release packaging, update feeds & publish workflow ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5973](https://github.com/open-artifacts-ai/open-artifacts/issues/5973)) ([ab6cac2](https://github.com/open-artifacts-ai/open-artifacts/commit/ab6cac242b27d6ff681c19d2d0c2df3f8ab32567))
* **extension:** add Firefox MV3 support, OAuth redirect & AMO packaging ([#5976](https://github.com/open-artifacts-ai/open-artifacts/issues/5976)) ([#5979](https://github.com/open-artifacts-ai/open-artifacts/issues/5979)) ([503e360](https://github.com/open-artifacts-ai/open-artifacts/commit/503e3609a362de0597a377743142bb827a737e0f))


### Bug Fixes

* **search:** resolve end-to-end semantic Library search gaps ([#5706](https://github.com/open-artifacts-ai/open-artifacts/issues/5706)) ([#5980](https://github.com/open-artifacts-ai/open-artifacts/issues/5980)) ([20a3c59](https://github.com/open-artifacts-ai/open-artifacts/commit/20a3c59dac1d9d93f967ac9264b86e8f7ac9656a))

## [0.673.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.673.0...v0.673.1) (2026-12-26)


### Bug Fixes

* **auth:** switch reduced-motion play button to 44px circle at &lt;=1000px ([#5964](https://github.com/open-artifacts-ai/open-artifacts/issues/5964)) ([#5974](https://github.com/open-artifacts-ai/open-artifacts/issues/5974)) ([ba12d73](https://github.com/open-artifacts-ai/open-artifacts/commit/ba12d73048a358647cd3dcf25792f3674787499c))

## [0.673.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.672.0...v0.673.0) (2026-12-26)


### Features

* **desktop-rune:** Phase 10 verified updater install, native notifications, and tray/find/menu wiring ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5965](https://github.com/open-artifacts-ai/open-artifacts/issues/5965)) ([6a41c6a](https://github.com/open-artifacts-ai/open-artifacts/commit/6a41c6a7d4d1ef6bc0fe0b4a7b3883802cb4a219))
* **release:** build and attach Chrome extension zip and SHA-256 to GitHub Releases ([#5969](https://github.com/open-artifacts-ai/open-artifacts/issues/5969)) ([#5971](https://github.com/open-artifacts-ai/open-artifacts/issues/5971)) ([e9ac899](https://github.com/open-artifacts-ai/open-artifacts/commit/e9ac899167f4dd641f5cb6255cac3422a394578d))

## [0.672.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.671.0...v0.672.0) (2026-12-26)


### Features

* **auth:** restyle SignIn, CodeSignIn, and auth routes to v10 Landing refresh ([#5959](https://github.com/open-artifacts-ai/open-artifacts/issues/5959)) ([#5962](https://github.com/open-artifacts-ai/open-artifacts/issues/5962)) ([9de84dc](https://github.com/open-artifacts-ai/open-artifacts/commit/9de84dc9c3d91a2524819f83afa86c775332fa7c))

## [0.671.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.670.0...v0.671.0) (2026-12-26)


### Features

* **desktop-rune:** Phase 9 Settings Updates & Advanced tabs and Design parity polish ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5960](https://github.com/open-artifacts-ai/open-artifacts/issues/5960)) ([85b2644](https://github.com/open-artifacts-ai/open-artifacts/commit/85b2644ddb025e94a60c8f96ec95d201151f0ffa))
* **search:** switch DO-local Library search to BGE Small 384d at 0.59 threshold ([#5706](https://github.com/open-artifacts-ai/open-artifacts/issues/5706)) ([#5961](https://github.com/open-artifacts-ai/open-artifacts/issues/5961)) ([8a5c251](https://github.com/open-artifacts-ai/open-artifacts/commit/8a5c25102653f91fda91373c50a791fa8fba8dea))

## [0.670.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.669.0...v0.670.0) (2026-12-26)


### Features

* **desktop-rune:** Phase 8 background remote sync polling and doc/bundle pull parity ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5956](https://github.com/open-artifacts-ai/open-artifacts/issues/5956)) ([9dd9cf7](https://github.com/open-artifacts-ai/open-artifacts/commit/9dd9cf7fdf39f402e398a2a52d5fc3b2282c2803))

## [0.669.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.668.0...v0.669.0) (2026-12-26)


### Features

* **desktop-rune:** Phase 7 live filesystem watcher and bidirectional pull sync with conflict copies ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5954](https://github.com/open-artifacts-ai/open-artifacts/issues/5954)) ([0ac3919](https://github.com/open-artifacts-ai/open-artifacts/commit/0ac3919e1fc2820e29e09c20c7bee7755149ad6d))

## [0.668.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.667.0...v0.668.0) (2026-12-26)


### Features

* **desktop-rune:** Phase 6 settings frame parity, off-thread HTTPS folder sync, and window.oaDesktop presenter bridge ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5950](https://github.com/open-artifacts-ai/open-artifacts/issues/5950)) ([e966bc6](https://github.com/open-artifacts-ai/open-artifacts/commit/e966bc69b27000be2f654d4910bfc08c782aa00e))

## [0.667.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.666.0...v0.667.0) (2026-12-26)


### Features

* **bus:** harness-driven automatic working/idle turn hooks and staleness TTL ([#4179](https://github.com/open-artifacts-ai/open-artifacts/issues/4179) Slice 1) ([#5946](https://github.com/open-artifacts-ai/open-artifacts/issues/5946)) ([5fe1746](https://github.com/open-artifacts-ai/open-artifacts/commit/5fe1746b1a1c50919832f474907ee7bbbf1045a6))
* **search:** rank Library vectors in the workspace database ([#5706](https://github.com/open-artifacts-ai/open-artifacts/issues/5706)) ([#5935](https://github.com/open-artifacts-ai/open-artifacts/issues/5935)) ([5d17be1](https://github.com/open-artifacts-ai/open-artifacts/commit/5d17be1ce5ccb0dcb685f287e9d0136522754ced))

## [0.666.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.665.2...v0.666.0) (2026-12-26)


### Features

* **desktop-rune:** Phase 5 local folder sync engine and sandboxed presenter bridge ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5944](https://github.com/open-artifacts-ai/open-artifacts/issues/5944)) ([54bd761](https://github.com/open-artifacts-ai/open-artifacts/commit/54bd7613fceed9c7e7b18d5e5f61d9d7177e3848))

## [0.665.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.665.1...v0.665.2) (2026-12-26)


### Bug Fixes

* **bus:** record per-call Codex link verdicts across metadata and no-daemon paths ([#3325](https://github.com/open-artifacts-ai/open-artifacts/issues/3325)) ([#5945](https://github.com/open-artifacts-ai/open-artifacts/issues/5945)) ([446a89a](https://github.com/open-artifacts-ai/open-artifacts/commit/446a89ad931407c769113db328b571bce8e7ffd9))
* **mcp:** preserve negotiated 2025-03-26 protocol fallback without version header ([#3521](https://github.com/open-artifacts-ai/open-artifacts/issues/3521)) ([#5941](https://github.com/open-artifacts-ai/open-artifacts/issues/5941)) ([c22b669](https://github.com/open-artifacts-ai/open-artifacts/commit/c22b669d0e44092573cffbe55c087237a9bca15c))

## [0.665.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.665.0...v0.665.1) (2026-12-25)


### Bug Fixes

* **asks:** reserve "__own" option id alongside "other" ([#3588](https://github.com/open-artifacts-ai/open-artifacts/issues/3588)) ([#5936](https://github.com/open-artifacts-ai/open-artifacts/issues/5936)) ([a9eb5bb](https://github.com/open-artifacts-ai/open-artifacts/commit/a9eb5bbf850d58b6a0b796343b8c4f5644eb930a))
* **bus:** resolve git worktrees to mapped repo instance and prevent silent unmapped self ([#3239](https://github.com/open-artifacts-ai/open-artifacts/issues/3239)) ([#5938](https://github.com/open-artifacts-ai/open-artifacts/issues/5938)) ([ca9b506](https://github.com/open-artifacts-ai/open-artifacts/commit/ca9b5068412a5ee5d614d248a818f617d26448ff))
* **bus:** surface agy_hello split-brain refusal and block duplicate-PID writes ([#3520](https://github.com/open-artifacts-ai/open-artifacts/issues/3520)) ([#5940](https://github.com/open-artifacts-ai/open-artifacts/issues/5940)) ([704f01b](https://github.com/open-artifacts-ai/open-artifacts/commit/704f01bb8d961a0649bd4086c63acdd12bee8bb4))
* **desktop:** harden multi-instance routing, tabs & removal + E2E suite ([#4283](https://github.com/open-artifacts-ai/open-artifacts/issues/4283)) ([#5928](https://github.com/open-artifacts-ai/open-artifacts/issues/5928)) ([eaae29a](https://github.com/open-artifacts-ai/open-artifacts/commit/eaae29ac022cdc0185cb2098d0f06862977a38d7))

## [0.665.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.664.1...v0.665.0) (2026-12-25)


### Features

* **bus:** attribute subagent calls to the parent through a daemon-verified binding ([#5932](https://github.com/open-artifacts-ai/open-artifacts/issues/5932)) ([9aa34fb](https://github.com/open-artifacts-ai/open-artifacts/commit/9aa34fb890f58b859c39906946d5a5e09d187e9c))

## [0.664.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.664.0...v0.664.1) (2026-12-25)


### Bug Fixes

* **notifications:** backfill interrupt and stop using needs_you_browser ([#3687](https://github.com/open-artifacts-ai/open-artifacts/issues/3687) step 1) ([#5930](https://github.com/open-artifacts-ai/open-artifacts/issues/5930)) ([0fc0eef](https://github.com/open-artifacts-ai/open-artifacts/commit/0fc0eefca9d524ce10208e97baaf359bf8969a4f))

## [0.664.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.663.0...v0.664.0) (2026-12-25)


### Features

* **bus:** daemon confirm for every native kind's away rows ([#3661](https://github.com/open-artifacts-ai/open-artifacts/issues/3661)) ([#5929](https://github.com/open-artifacts-ai/open-artifacts/issues/5929)) ([f6e215a](https://github.com/open-artifacts-ai/open-artifacts/commit/f6e215ac8f47576c386152f9a581a07b96f8808f))

## [0.663.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.662.1...v0.663.0) (2026-12-25)


### Features

* **desktop-rune:** Phase 4 memory import, stdio relay status and dogfood builds ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5926](https://github.com/open-artifacts-ai/open-artifacts/issues/5926)) ([94498a7](https://github.com/open-artifacts-ai/open-artifacts/commit/94498a792a9a6c70eab550aedcb6017e70a7ced4))


### Bug Fixes

* **asks:** backfill legacy ask_effects and stop reading retired tables ([#4730](https://github.com/open-artifacts-ai/open-artifacts/issues/4730)) ([#5927](https://github.com/open-artifacts-ai/open-artifacts/issues/5927)) ([291d399](https://github.com/open-artifacts-ai/open-artifacts/commit/291d3991338b5cdc04ed921872f7f3e4a9eb0378))

## [0.662.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.662.0...v0.662.1) (2026-12-25)


### Bug Fixes

* **comments:** revert PR [#5892](https://github.com/open-artifacts-ai/open-artifacts/issues/5892) (asks.human_create, Closes [#2666](https://github.com/open-artifacts-ai/open-artifacts/issues/2666)) ([#5925](https://github.com/open-artifacts-ai/open-artifacts/issues/5925)) ([542cfbe](https://github.com/open-artifacts-ai/open-artifacts/commit/542cfbea2d2560e3ea0636b73cb0fa830e626447))

## [0.662.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.661.1...v0.662.0) (2026-12-25)


### Features

* **admin:** add hosted support-access grants, read-only impersonation, and metadata telemetry behind admin.support_access ([#5910](https://github.com/open-artifacts-ai/open-artifacts/issues/5910)) ([6bfb357](https://github.com/open-artifacts-ai/open-artifacts/commit/6bfb357a457be42db6bebcf8d36f8f7a03f4d266))
* **desktop-rune:** Phase 3 handoff onboarding, theme sync, single-instance IPC, native webview & cross-platform CI ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5915](https://github.com/open-artifacts-ai/open-artifacts/issues/5915)) ([bf0e330](https://github.com/open-artifacts-ai/open-artifacts/commit/bf0e33004014840be8d2010b998b0ca40016ada8))

## [0.661.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.661.0...v0.661.1) (2026-12-25)


### Bug Fixes

* **flags:** retire soaked comments.reaction_cards flag ([#5109](https://github.com/open-artifacts-ai/open-artifacts/issues/5109)) ([#5908](https://github.com/open-artifacts-ai/open-artifacts/issues/5908)) ([75a46db](https://github.com/open-artifacts-ai/open-artifacts/commit/75a46dbcd357268d797c1b2468e192ba2340908c))
* **flags:** retire soaked memory.enabled flag ([#5103](https://github.com/open-artifacts-ai/open-artifacts/issues/5103)) ([#5896](https://github.com/open-artifacts-ai/open-artifacts/issues/5896)) ([393b3c0](https://github.com/open-artifacts-ai/open-artifacts/commit/393b3c0d38ae0fed14306ced80e32c7466aa7f2c))

## [0.661.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.660.0...v0.661.0) (2026-12-25)


### Features

* **onboarding:** Desktop-first onboarding behind onboarding.desktop_first ([#5851](https://github.com/open-artifacts-ai/open-artifacts/issues/5851)) ([#5898](https://github.com/open-artifacts-ai/open-artifacts/issues/5898)) ([fb50464](https://github.com/open-artifacts-ai/open-artifacts/commit/fb50464c7d08e6c49e7a7f0a7671e54928520248))


### Bug Fixes

* **server:** defer heavy top-level Worker startup work to fix code 10021 ([#5899](https://github.com/open-artifacts-ai/open-artifacts/issues/5899)) ([#5904](https://github.com/open-artifacts-ai/open-artifacts/issues/5904)) ([b7b50ea](https://github.com/open-artifacts-ai/open-artifacts/commit/b7b50eadcf719ce2518e47ffed681542f8ab0346))

## [0.660.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.659.0...v0.660.0) (2026-12-25)


### Features

* **desktop-rune:** Phase 2 auth/keychain, bus sidecar, platform webview adapters, updater & Rust CI ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5905](https://github.com/open-artifacts-ai/open-artifacts/issues/5905)) ([4c1a497](https://github.com/open-artifacts-ai/open-artifacts/commit/4c1a497c5192353e5749271f88ccb3064f954b6c))
* **videos:** film the launch cut and five tutorials with a new camera ([#5901](https://github.com/open-artifacts-ai/open-artifacts/issues/5901)) ([35f00f3](https://github.com/open-artifacts-ai/open-artifacts/commit/35f00f391ad6de7300e4d615a58d6678cee34f9e))


### Bug Fixes

* **mcp:** describe valid settings operations and proposal targets ([#5906](https://github.com/open-artifacts-ai/open-artifacts/issues/5906)) ([80ad1c6](https://github.com/open-artifacts-ai/open-artifacts/commit/80ad1c60fbde0533e75c75c67cdb197ce8b7c995))

## [0.659.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.658.0...v0.659.0) (2026-12-25)


### Features

* **connectors:** local stdio MCP Desktop helper relay behind ai.local_stdio_connectors ([#5900](https://github.com/open-artifacts-ai/open-artifacts/issues/5900)) ([bca18a7](https://github.com/open-artifacts-ai/open-artifacts/commit/bca18a7bc8bdf1c4d02ae46f9ec7679559904d2c))

## [0.658.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.657.0...v0.658.0) (2026-12-25)


### Features

* **comments:** REST API & authz for human asks behind asks.human_create (Slice 1, Refs [#2666](https://github.com/open-artifacts-ai/open-artifacts/issues/2666)) ([#5892](https://github.com/open-artifacts-ai/open-artifacts/issues/5892)) ([64f151c](https://github.com/open-artifacts-ai/open-artifacts/commit/64f151cce8f77a1a47d8f29d11c3b20098d7b373))
* **desktop-rune:** Phase 1 native Rune shell alongside Electron ([#4997](https://github.com/open-artifacts-ai/open-artifacts/issues/4997)) ([#5891](https://github.com/open-artifacts-ai/open-artifacts/issues/5891)) ([828aa59](https://github.com/open-artifacts-ai/open-artifacts/commit/828aa59aa3109f37508e5fc6d5aa094ca50d584c))
* **desktop:** add Desktop Settings Appearance picker, sync & finish [#4657](https://github.com/open-artifacts-ai/open-artifacts/issues/4657)/[#4778](https://github.com/open-artifacts-ai/open-artifacts/issues/4778)/[#5310](https://github.com/open-artifacts-ai/open-artifacts/issues/5310) parity ([#5888](https://github.com/open-artifacts-ai/open-artifacts/issues/5888)) ([8f8ab70](https://github.com/open-artifacts-ai/open-artifacts/commit/8f8ab7033f8eb0a8b7e77290bfc88c873494854a))
* **ios:** close final iPhone v2 and Theme Picker parity gaps ([#5885](https://github.com/open-artifacts-ai/open-artifacts/issues/5885)) ([e806c17](https://github.com/open-artifacts-ai/open-artifacts/commit/e806c17df06df5928030a62167ce96164f75119c))


### Bug Fixes

* **ai:** require settings confirmation for page text in comment anchors ([#5897](https://github.com/open-artifacts-ai/open-artifacts/issues/5897)) ([737481f](https://github.com/open-artifacts-ai/open-artifacts/commit/737481f5a22dc56d093b2e84bd576958adbf8ac5))

## [0.657.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.656.0...v0.657.0) (2026-12-25)


### Features

* **landing:** fix video capture after docs migration and add R2 /videos/* delivery ([#4943](https://github.com/open-artifacts-ai/open-artifacts/issues/4943)) ([#5893](https://github.com/open-artifacts-ai/open-artifacts/issues/5893)) ([cb06bba](https://github.com/open-artifacts-ai/open-artifacts/commit/cb06bbaff9b05b32ccbee2e7aff52cb985316388))


### Bug Fixes

* **landing:** show Download in nav/footer and quiet Download Desktop on phones and Linux ([#5886](https://github.com/open-artifacts-ai/open-artifacts/issues/5886)) ([900b099](https://github.com/open-artifacts-ai/open-artifacts/commit/900b099fa091241271f48961e159578ccc0a7841))
* **viewer:** use warning-border token on open Ask cards in flat right shelf ([#4780](https://github.com/open-artifacts-ai/open-artifacts/issues/4780)) ([#5894](https://github.com/open-artifacts-ai/open-artifacts/issues/5894)) ([207b81d](https://github.com/open-artifacts-ai/open-artifacts/commit/207b81d36cb150c0c47eb92d3770261348fe8092))

## [0.656.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.655.0...v0.656.0) (2026-12-25)


### Features

* **comments:** freehand drawing anchors backend, schema & authz ([#1468](https://github.com/open-artifacts-ai/open-artifacts/issues/1468) Slice 1) ([#5889](https://github.com/open-artifacts-ai/open-artifacts/issues/5889)) ([9384a1a](https://github.com/open-artifacts-ai/open-artifacts/commit/9384a1ad5de78c7a69d2665f1bff2e72e1df189d))
* **desktop:** add 1-click local-scan and memory import UI (Refs [#5643](https://github.com/open-artifacts-ai/open-artifacts/issues/5643)) ([#5884](https://github.com/open-artifacts-ai/open-artifacts/issues/5884)) ([0a54570](https://github.com/open-artifacts-ai/open-artifacts/commit/0a5457087461294a7d03288a0fe08348583183b6))
* **search:** add test-only library-index hook for staging retrieval benchmarks ([#5706](https://github.com/open-artifacts-ai/open-artifacts/issues/5706)) ([#5890](https://github.com/open-artifacts-ai/open-artifacts/issues/5890)) ([f81f6bb](https://github.com/open-artifacts-ai/open-artifacts/commit/f81f6bbb01c030007e4e85393315122c24de39b2))

## [0.655.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.654.2...v0.655.0) (2026-12-25)


### Features

* **auth:** add opt-in directory reviewer sandbox sign-in and workspace seeder ([#5661](https://github.com/open-artifacts-ai/open-artifacts/issues/5661)) ([#5882](https://github.com/open-artifacts-ai/open-artifacts/issues/5882)) ([1fbcfeb](https://github.com/open-artifacts-ai/open-artifacts/commit/1fbcfeb997e78f690095e2441c9d29f130823a6b))

## [0.654.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.654.1...v0.654.2) (2026-12-25)


### Bug Fixes

* **bus:** add Hermes proof durability, symlink/home lookup, and stabilize /mcp proof tests (Refs [#1856](https://github.com/open-artifacts-ai/open-artifacts/issues/1856)) ([#5881](https://github.com/open-artifacts-ai/open-artifacts/issues/5881)) ([90c9d62](https://github.com/open-artifacts-ai/open-artifacts/commit/90c9d62c85543133ded131656b219011fcc4da96))
* **xshare:** preserve stored artifact title on share revoke ([#5880](https://github.com/open-artifacts-ai/open-artifacts/issues/5880)) ([1ce4c4f](https://github.com/open-artifacts-ai/open-artifacts/commit/1ce4c4f95fd8ab1492896a69769cdd8ff467e7e8))

## [0.654.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.654.0...v0.654.1) (2026-12-25)


### Bug Fixes

* **flags:** retire soaked analytics.onboarding flag ([#5083](https://github.com/open-artifacts-ai/open-artifacts/issues/5083)) ([#5877](https://github.com/open-artifacts-ai/open-artifacts/issues/5877)) ([eca6354](https://github.com/open-artifacts-ai/open-artifacts/commit/eca6354b648eb4c0093216214e697857875114c6))

## [0.654.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.653.1...v0.654.0) (2026-12-25)


### Features

* **capture:** URL Quick Capture (+ New -&gt; From URL and Cmd+K) behind capture.url ([#5722](https://github.com/open-artifacts-ai/open-artifacts/issues/5722)) ([#5853](https://github.com/open-artifacts-ai/open-artifacts/issues/5853)) ([12a0b7a](https://github.com/open-artifacts-ai/open-artifacts/commit/12a0b7a022555cabfbd4eda56273279c7918dd18))

## [0.653.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.653.0...v0.653.1) (2026-12-25)


### Bug Fixes

* **db:** drop retired artifacts.chat columns ([#5679](https://github.com/open-artifacts-ai/open-artifacts/issues/5679)) ([#5865](https://github.com/open-artifacts-ai/open-artifacts/issues/5865)) ([6a9be95](https://github.com/open-artifacts-ai/open-artifacts/commit/6a9be95f42bce190cd6f90892f26118742ba8ed0))

## [0.653.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.652.0...v0.653.0) (2026-12-25)


### Features

* **auth:** fine-grained PAT scopes behind auth.scoped_pats ([#5782](https://github.com/open-artifacts-ai/open-artifacts/issues/5782)) ([#5856](https://github.com/open-artifacts-ai/open-artifacts/issues/5856)) ([543c8a1](https://github.com/open-artifacts-ai/open-artifacts/commit/543c8a160ab4c07ec445683235a0993be415570d))
* **distribution:** add reproducible Agent Plugin ZIP builder, Claude plugin manifest & MCP D1 polish ([#5661](https://github.com/open-artifacts-ai/open-artifacts/issues/5661)) ([#5872](https://github.com/open-artifacts-ai/open-artifacts/issues/5872)) ([511d492](https://github.com/open-artifacts-ai/open-artifacts/commit/511d4921996bb8d514e9e229722d397952d3554b))

## [0.652.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.651.0...v0.652.0) (2026-12-25)


### Features

* **capture:** zero-bot meeting transcript capture behind capture.meetings ([#5723](https://github.com/open-artifacts-ai/open-artifacts/issues/5723)) ([#5854](https://github.com/open-artifacts-ai/open-artifacts/issues/5854)) ([b091dc9](https://github.com/open-artifacts-ai/open-artifacts/commit/b091dc92a891171d03d54a4dda4648427f3ca015))
* **chrome-extension:** harden MV3 extension, official brand icons, CI pipeline & Chromium E2E ([#5861](https://github.com/open-artifacts-ai/open-artifacts/issues/5861)) ([c8f6ac0](https://github.com/open-artifacts-ai/open-artifacts/commit/c8f6ac086b83bb6df1722f4b9a11b2a91c6a8558))
* **dashboard:** align [#5643](https://github.com/open-artifacts-ai/open-artifacts/issues/5643) memory import & review UI to DoR v16 ([#5871](https://github.com/open-artifacts-ai/open-artifacts/issues/5871)) ([6a78d43](https://github.com/open-artifacts-ai/open-artifacts/commit/6a78d43d7957cfe5f6536ed95d78e735438075f7))
* **dashboard:** consolidate duplicate Roles tables on Agents &gt; Roles ([#5784](https://github.com/open-artifacts-ai/open-artifacts/issues/5784)) ([#5838](https://github.com/open-artifacts-ai/open-artifacts/issues/5838)) ([f7c1bf9](https://github.com/open-artifacts-ai/open-artifacts/commit/f7c1bf946d59438bb32744368578d056d109022c))
* **desktop:** multi-instance switcher, Settings, dialogs & tray UI (Refs [#4283](https://github.com/open-artifacts-ai/open-artifacts/issues/4283)) ([#5855](https://github.com/open-artifacts-ai/open-artifacts/issues/5855)) ([109adb8](https://github.com/open-artifacts-ai/open-artifacts/commit/109adb82a6c89fa1678721cf52ddd4fac5441bd2))


### Bug Fixes

* **ai:** describe how to reach settings in the active tool catalog ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5857](https://github.com/open-artifacts-ai/open-artifacts/issues/5857)) ([9c13c8b](https://github.com/open-artifacts-ai/open-artifacts/commit/9c13c8b56bdaac658e680bdea36570fefa033e77))
* **connectors:** close [#5846](https://github.com/open-artifacts-ai/open-artifacts/issues/5846) audit gaps and ship Connectors Redesign ([#5868](https://github.com/open-artifacts-ai/open-artifacts/issues/5868)) ([8b4ca9d](https://github.com/open-artifacts-ai/open-artifacts/commit/8b4ca9df3377ba9944e4195b3a095401ccc1fcc3))
* **mcp:** raise get_artifact slice limit to 5 MB with downloadUrl hint ([#5848](https://github.com/open-artifacts-ai/open-artifacts/issues/5848)) ([c1e17a8](https://github.com/open-artifacts-ai/open-artifacts/commit/c1e17a8756345bd1368caed9b3ae08f83bd96ef5))
* **release:** align version files with latest released tag v0.651.0 ([#5873](https://github.com/open-artifacts-ai/open-artifacts/issues/5873)) ([c8cafd1](https://github.com/open-artifacts-ai/open-artifacts/commit/c8cafd1b31f1433ffdd4f76acc4cfc1dde16aa63))

## [0.651.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.650.2...v0.651.0) (2026-12-25)


### Features

* **ios,capture:** align Share Sheet extension with v6 DoR and add offline queue ([#5724](https://github.com/open-artifacts-ai/open-artifacts/issues/5724)) ([#5810](https://github.com/open-artifacts-ai/open-artifacts/issues/5810)) ([078e28e](https://github.com/open-artifacts-ai/open-artifacts/commit/078e28e8fbd7dd0fca6167c34f8f196eda690ae9))


### Bug Fixes

* **bus,agents:** user-named CyberStrike, Pi and Codex sessions read as named ([#3652](https://github.com/open-artifacts-ai/open-artifacts/issues/3652)) ([#5859](https://github.com/open-artifacts-ai/open-artifacts/issues/5859)) ([b817573](https://github.com/open-artifacts-ai/open-artifacts/commit/b817573a79f91a4a89dc9904bd40c8a4e3f7d1b6))
* **connectors:** make 1-click OAuth presets connect or say why they can't ([#5839](https://github.com/open-artifacts-ai/open-artifacts/issues/5839)) ([#5852](https://github.com/open-artifacts-ai/open-artifacts/issues/5852)) ([c882389](https://github.com/open-artifacts-ai/open-artifacts/commit/c88238945d4a8e1b0ec993a3404470f3664cf631))
* **dashboard:** clarify ambiguous 'Cancel' copy on Agent Actions Delivered pill ([#5850](https://github.com/open-artifacts-ai/open-artifacts/issues/5850)) ([ecb7732](https://github.com/open-artifacts-ai/open-artifacts/commit/ecb77324f8134b7597056f899acb401e7d0548c1))
* **doc:** persist custom image widths when dragged smaller than fit ([#5785](https://github.com/open-artifacts-ai/open-artifacts/issues/5785)) ([#5849](https://github.com/open-artifacts-ai/open-artifacts/issues/5849)) ([f9bdd59](https://github.com/open-artifacts-ai/open-artifacts/commit/f9bdd590cdcc9fc11055486d0fdf9548c9fcdd1e))
* **flags:** retire superseded app.stale_tab_reload flag ([#5833](https://github.com/open-artifacts-ai/open-artifacts/issues/5833)) ([#5834](https://github.com/open-artifacts-ai/open-artifacts/issues/5834)) ([517307d](https://github.com/open-artifacts-ai/open-artifacts/commit/517307dc075f2e802f7b2bb9027e2a63f2ec5c59))
* **library:** remove 'Pause border' button from @Assistant panel header ([#5836](https://github.com/open-artifacts-ai/open-artifacts/issues/5836)) ([121e671](https://github.com/open-artifacts-ai/open-artifacts/commit/121e671c9cab2550016ac66910ac61afa925f263))
* **viewer:** the phone Comments scrim can no longer outlive its sheet ([#3053](https://github.com/open-artifacts-ai/open-artifacts/issues/3053)) ([#5858](https://github.com/open-artifacts-ai/open-artifacts/issues/5858)) ([1b85a86](https://github.com/open-artifacts-ai/open-artifacts/commit/1b85a867953b243b77ac73b90203042875a1a8d1))

## [0.650.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.650.1...v0.650.2) (2026-12-25)


### Bug Fixes

* **dashboard,mobile:** match owner and live agent face sizes and fix highlight ring clipping in header ([#5847](https://github.com/open-artifacts-ai/open-artifacts/issues/5847)) ([9e5a418](https://github.com/open-artifacts-ai/open-artifacts/commit/9e5a418f6babe614925a9ef5163b05e6e5c06aa8))

## [0.650.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.650.0...v0.650.1) (2026-12-25)


### Bug Fixes

* **db:** drop unused bus_send_keys table ([#5795](https://github.com/open-artifacts-ai/open-artifacts/issues/5795)) ([#5843](https://github.com/open-artifacts-ai/open-artifacts/issues/5843)) ([7f8cfcc](https://github.com/open-artifacts-ai/open-artifacts/commit/7f8cfccbdba2034cfd36a03455b04be3137f5b7e))

## [0.650.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.649.0...v0.650.0) (2026-12-25)


### Features

* **desktop:** multi-instance core isolation, IPC, sync bindings & tray model (Refs [#4283](https://github.com/open-artifacts-ai/open-artifacts/issues/4283)) ([#5811](https://github.com/open-artifacts-ai/open-artifacts/issues/5811)) ([13c135a](https://github.com/open-artifacts-ai/open-artifacts/commit/13c135ab094425f64342a7df53992927bd93a615))


### Bug Fixes

* consolidate open-artifacts.com/docs onto docs.open-artifacts.com ([#5822](https://github.com/open-artifacts-ai/open-artifacts/issues/5822)) ([182f123](https://github.com/open-artifacts-ai/open-artifacts/commit/182f12382897a9db06185c5e338afc271569fbcc))

## [0.649.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.648.0...v0.649.0) (2026-12-25)


### Features

* **desktop,ci:** publish Desktop releases under immutable v*-desktop tags ([#5701](https://github.com/open-artifacts-ai/open-artifacts/issues/5701)) ([#5835](https://github.com/open-artifacts-ai/open-artifacts/issues/5835)) ([80255d2](https://github.com/open-artifacts-ai/open-artifacts/commit/80255d2e9338d0b7a6feaae1e2c54fe4b41b657b))


### Bug Fixes

* **ai:** scope peer outreach to the current request ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5837](https://github.com/open-artifacts-ai/open-artifacts/issues/5837)) ([705780a](https://github.com/open-artifacts-ai/open-artifacts/commit/705780a78c74c1a33c0faf871cd8b310f7440af0))

## [0.648.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.647.0...v0.648.0) (2026-12-25)


### Features

* **capture:** [#5726](https://github.com/open-artifacts-ai/open-artifacts/issues/5726) Slice 2 browser extension popup and Desktop quick-capture UI ([#5812](https://github.com/open-artifacts-ai/open-artifacts/issues/5812)) ([aac6b48](https://github.com/open-artifacts-ai/open-artifacts/commit/aac6b480662907086a65ad4bb6e98ed89b97cce3))

## [0.647.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.646.4...v0.647.0) (2026-12-25)


### Features

* **capture:** Email-to-Artifact Slice 2 Settings UI behind capture.email ([#5725](https://github.com/open-artifacts-ai/open-artifacts/issues/5725)) ([#5813](https://github.com/open-artifacts-ai/open-artifacts/issues/5813)) ([9900fab](https://github.com/open-artifacts-ai/open-artifacts/commit/9900fabdde22704c26221578de3d8d6e45a732fb))

## [0.646.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.646.3...v0.646.4) (2026-12-25)


### Bug Fixes

* **desktop:** skip auto-update manifests for unsigned preview releases ([#5701](https://github.com/open-artifacts-ai/open-artifacts/issues/5701)) ([#5807](https://github.com/open-artifacts-ai/open-artifacts/issues/5807)) ([22cd19d](https://github.com/open-artifacts-ai/open-artifacts/commit/22cd19d02dc557352dd7b7a0a2902039d7356134))

## [0.646.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.646.2...v0.646.3) (2026-12-24)


### Bug Fixes

* **ai,bus:** expose oa_bus tools to Library @Assistant ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5804](https://github.com/open-artifacts-ai/open-artifacts/issues/5804)) ([47a6330](https://github.com/open-artifacts-ai/open-artifacts/commit/47a633017f493bae8b8f4a254e138328461f6527))

## [0.646.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.646.1...v0.646.2) (2026-12-24)


### Bug Fixes

* **ci:** guard desktop-release downstream jobs against skipped sign-windows-app ([#5701](https://github.com/open-artifacts-ai/open-artifacts/issues/5701)) ([#5802](https://github.com/open-artifacts-ai/open-artifacts/issues/5802)) ([5c89509](https://github.com/open-artifacts-ai/open-artifacts/commit/5c89509ee633afcc06acade74eb2b6cc708b9c72))

## [0.646.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.646.0...v0.646.1) (2026-12-24)


### Bug Fixes

* **agent-actions:** compute live role online state in pagePublisher ([#5797](https://github.com/open-artifacts-ai/open-artifacts/issues/5797)) ([#5799](https://github.com/open-artifacts-ai/open-artifacts/issues/5799)) ([4c6a37b](https://github.com/open-artifacts-ai/open-artifacts/commit/4c6a37b20b6667bbe9e86a19a195735d5959b7d1))

## [0.646.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.645.5...v0.646.0) (2026-12-24)


### Features

* **search:** add 4-path staging benchmark for semantic Library search ([#5705](https://github.com/open-artifacts-ai/open-artifacts/issues/5705)) ([#5792](https://github.com/open-artifacts-ai/open-artifacts/issues/5792)) ([bb4bcdc](https://github.com/open-artifacts-ai/open-artifacts/commit/bb4bcdc2dad30834d547922e5e0f38554ab5c84b))

## [0.645.5](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.645.4...v0.645.5) (2026-12-24)


### Bug Fixes

* **bus:** run Claude Code clear waiting-hooks async with late-clear guard ([#5704](https://github.com/open-artifacts-ai/open-artifacts/issues/5704)) ([#5791](https://github.com/open-artifacts-ai/open-artifacts/issues/5791)) ([fa0e7f5](https://github.com/open-artifacts-ai/open-artifacts/commit/fa0e7f56790c6e4e1d476e755ab4009ba1305056))

## [0.645.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.645.3...v0.645.4) (2026-12-24)


### Bug Fixes

* **bus:** remove unused bus.send_only feature ([#4984](https://github.com/open-artifacts-ai/open-artifacts/issues/4984)) ([#5787](https://github.com/open-artifacts-ai/open-artifacts/issues/5787)) ([20eb065](https://github.com/open-artifacts-ai/open-artifacts/commit/20eb06529e0c5a6682d11947bccf7e5cd0436d4a))

## [0.645.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.645.2...v0.645.3) (2026-12-24)


### Bug Fixes

* **comments/bus:** resolve live identity/role in threadReply and distinguish drop from expiry ([#5779](https://github.com/open-artifacts-ai/open-artifacts/issues/5779)) ([#5781](https://github.com/open-artifacts-ai/open-artifacts/issues/5781)) ([fcf7e48](https://github.com/open-artifacts-ai/open-artifacts/commit/fcf7e48565208d16cc97f4124a50abca717cbb74))

## [0.645.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.645.1...v0.645.2) (2026-12-24)


### Bug Fixes

* **bus/agy:** persist BRIEF_RULES in oa-bus plugin rules/AGENTS.md across /compact ([#5778](https://github.com/open-artifacts-ai/open-artifacts/issues/5778)) ([#5780](https://github.com/open-artifacts-ai/open-artifacts/issues/5780)) ([32f3cd3](https://github.com/open-artifacts-ai/open-artifacts/commit/32f3cd369345097c0ac754c57f2c15c7ddf163b9))

## [0.645.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.645.0...v0.645.1) (2026-12-24)


### Bug Fixes

* **flags:** retire soaked viewer.top_nav_v2 and share.panel_v2 flags ([#4799](https://github.com/open-artifacts-ai/open-artifacts/issues/4799), [#4802](https://github.com/open-artifacts-ai/open-artifacts/issues/4802)) ([#5755](https://github.com/open-artifacts-ai/open-artifacts/issues/5755)) ([5332248](https://github.com/open-artifacts-ai/open-artifacts/commit/5332248e57f39aa9d0987b7422b5d9eb1f988260))

## [0.645.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.644.0...v0.645.0) (2026-12-24)


### Features

* **ai:** expose three permission-filtered Knowledge Graph reads to Assistant ([#5772](https://github.com/open-artifacts-ai/open-artifacts/issues/5772)) ([095c39b](https://github.com/open-artifacts-ai/open-artifacts/commit/095c39bc26f61078976c01c4a78e0be9ef89ede2))
* **dashboard:** [#5718](https://github.com/open-artifacts-ai/open-artifacts/issues/5718) Slice 2 Knowledge Graph Viewer UI & Entity Timeline ([#5771](https://github.com/open-artifacts-ai/open-artifacts/issues/5771)) ([ff723a2](https://github.com/open-artifacts-ai/open-artifacts/commit/ff723a2557ee051b1704645280950e602969a4c4))

## [0.644.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.643.0...v0.644.0) (2026-12-24)


### Features

* **graph:** Knowledge Graph Slice 1 schema, backlinks, entities, lineage API & MCP ([#5718](https://github.com/open-artifacts-ai/open-artifacts/issues/5718)) ([#5758](https://github.com/open-artifacts-ai/open-artifacts/issues/5758)) ([f46b39e](https://github.com/open-artifacts-ai/open-artifacts/commit/f46b39e4fcb43fcf6cb9560e994928e89e3e8d58))

## [0.643.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.642.0...v0.643.0) (2026-12-24)


### Features

* **dashboard:** [#5643](https://github.com/open-artifacts-ai/open-artifacts/issues/5643) Slice 3B transcript-only Memory review UI ([#5765](https://github.com/open-artifacts-ai/open-artifacts/issues/5765)) ([845f387](https://github.com/open-artifacts-ai/open-artifacts/commit/845f3879a515a7d76715821bebc0739f869b20d8))

## [0.642.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.641.0...v0.642.0) (2026-12-24)


### Features

* **dashboard:** silently auto-reload stale tabs behind dashboard.auto_reload ([#5739](https://github.com/open-artifacts-ai/open-artifacts/issues/5739)) ([#5754](https://github.com/open-artifacts-ai/open-artifacts/issues/5754)) ([24dfdaa](https://github.com/open-artifacts-ai/open-artifacts/commit/24dfdaa918e3ee0e7a90e9309752a5adfacf816b))

## [0.641.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.640.0...v0.641.0) (2026-12-24)


### Features

* **memory:** [#5643](https://github.com/open-artifacts-ai/open-artifacts/issues/5643) Slice 3A local packet scanner, Export ZIP parser, idempotent distill & stage_memory_proposals MCP ([#5757](https://github.com/open-artifacts-ai/open-artifacts/issues/5757)) ([7b986e7](https://github.com/open-artifacts-ai/open-artifacts/commit/7b986e7ab56494570200de372d19a8606ebc6596))

## [0.640.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.639.0...v0.640.0) (2026-12-24)


### Features

* **capture:** [#5726](https://github.com/open-artifacts-ai/open-artifacts/issues/5726) Slice 1 browser clipper core, MV3 manifest & Desktop Cmd+Shift+O IPC ([#5760](https://github.com/open-artifacts-ai/open-artifacts/issues/5760)) ([d8e2b15](https://github.com/open-artifacts-ai/open-artifacts/commit/d8e2b155fd23e22289bd4bde8d72584e6e129584))

## [0.639.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.638.0...v0.639.0) (2026-12-24)


### Features

* **capture:** Email-to-Artifact Slice 1 backend, MIME parser & rotatable address behind capture.email ([#5725](https://github.com/open-artifacts-ai/open-artifacts/issues/5725)) ([#5756](https://github.com/open-artifacts-ai/open-artifacts/issues/5756)) ([74b2f05](https://github.com/open-artifacts-ai/open-artifacts/commit/74b2f05a68863a98511e7ecc2d12cc6a687e6f17))

## [0.638.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.637.1...v0.638.0) (2026-12-24)


### Features

* **members:** switch Members table to activity-only status (DoR 9dWcLuQjMfNUJcwh) ([#5753](https://github.com/open-artifacts-ai/open-artifacts/issues/5753)) ([3ebb50d](https://github.com/open-artifacts-ai/open-artifacts/commit/3ebb50d66debd8e9ded4c552dd4b79bf676ec10b))

## [0.637.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.637.0...v0.637.1) (2026-12-24)


### Bug Fixes

* **flags:** retire 6 Dec 21 soaked GA feature flags (Batch 1 of [#5334](https://github.com/open-artifacts-ai/open-artifacts/issues/5334)) ([#5740](https://github.com/open-artifacts-ai/open-artifacts/issues/5740)) ([a66466e](https://github.com/open-artifacts-ai/open-artifacts/commit/a66466eb6b4049a609dc755e46b3ab84a3c91e92))

## [0.637.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.636.0...v0.637.0) (2026-12-24)


### Features

* **ai:** add BYOK settings and composer UX behind ai.byok ([#5711](https://github.com/open-artifacts-ai/open-artifacts/issues/5711)) ([#5746](https://github.com/open-artifacts-ai/open-artifacts/issues/5746)) ([3e3d0e6](https://github.com/open-artifacts-ai/open-artifacts/commit/3e3d0e63b766b50ce3a6485373214636dafe05a2))

## [0.636.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.635.0...v0.636.0) (2026-12-24)


### Features

* **ai:** route @Assistant turns through workspace BYOK keys with opt-in fallback ([#5711](https://github.com/open-artifacts-ai/open-artifacts/issues/5711)) ([#5743](https://github.com/open-artifacts-ai/open-artifacts/issues/5743)) ([407e72a](https://github.com/open-artifacts-ai/open-artifacts/commit/407e72abbd3d8f3a79876c1537f5af11a73505eb))

## [0.635.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.634.0...v0.635.0) (2026-12-24)


### Features

* **search:** semantic Library search behind search.semantic_library ([#5705](https://github.com/open-artifacts-ai/open-artifacts/issues/5705)) ([#5737](https://github.com/open-artifacts-ai/open-artifacts/issues/5737)) ([c150a22](https://github.com/open-artifacts-ai/open-artifacts/commit/c150a22b891bebfb702ecc87e3d28b5ad9bdc53c))

## [0.634.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.633.1...v0.634.0) (2026-12-23)


### Features

* **ai:** store a workspace's own model key, with its API and turn guards ([#5711](https://github.com/open-artifacts-ai/open-artifacts/issues/5711)) ([#5735](https://github.com/open-artifacts-ai/open-artifacts/issues/5735)) ([7eba750](https://github.com/open-artifacts-ai/open-artifacts/commit/7eba7507a38123833c95571fbf9b9bf15dee702e))

## [0.633.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.633.0...v0.633.1) (2026-12-23)


### Bug Fixes

* **library:** lift the Assistant panel above the phone keyboard ([#5709](https://github.com/open-artifacts-ai/open-artifacts/issues/5709)) ([#5736](https://github.com/open-artifacts-ai/open-artifacts/issues/5736)) ([037098a](https://github.com/open-artifacts-ai/open-artifacts/commit/037098adba8cd88b8d913e3a6e90c95eafe839da))

## [0.633.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.632.1...v0.633.0) (2026-12-23)


### Features

* **viewer,share:** add interactive page permission request prompt and Share indicator ([#5710](https://github.com/open-artifacts-ai/open-artifacts/issues/5710)) ([#5716](https://github.com/open-artifacts-ai/open-artifacts/issues/5716)) ([80666d1](https://github.com/open-artifacts-ai/open-artifacts/commit/80666d11effc1bf905ac10426c8e900eb842ffcb))

## [0.632.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.632.0...v0.632.1) (2026-12-23)


### Bug Fixes

* **agent-actions:** complete reply and data runs on the agent's comment or data write ([#5715](https://github.com/open-artifacts-ai/open-artifacts/issues/5715)) ([#5732](https://github.com/open-artifacts-ai/open-artifacts/issues/5732)) ([56ce017](https://github.com/open-artifacts-ai/open-artifacts/commit/56ce017b4a9003f0bdded08b04572ad96888610e))

## [0.632.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.631.0...v0.632.0) (2026-12-23)


### Features

* **desktop,landing:** allow unsigned desktop-stable preview release and honest /download/ UX ([#5701](https://github.com/open-artifacts-ai/open-artifacts/issues/5701)) ([#5727](https://github.com/open-artifacts-ai/open-artifacts/issues/5727)) ([a9c0883](https://github.com/open-artifacts-ai/open-artifacts/commit/a9c08835ed373b03ca6be00757c4714c117a2ee8))
* **inbox:** add Gmail-style Select all matching UI and cross-page bulk triage ([#5708](https://github.com/open-artifacts-ai/open-artifacts/issues/5708) Slice 2) ([#5729](https://github.com/open-artifacts-ai/open-artifacts/issues/5729)) ([8ffccc1](https://github.com/open-artifacts-ai/open-artifacts/commit/8ffccc1fb5637b6601f63abe719b59d430251483))
* **library:** add 1px border shimmer every 8s to Library @Assistant pill ([#5719](https://github.com/open-artifacts-ai/open-artifacts/issues/5719)) ([#5728](https://github.com/open-artifacts-ai/open-artifacts/issues/5728)) ([2429524](https://github.com/open-artifacts-ai/open-artifacts/commit/242952465f5dfea00710a8d0d971dabac0dcc712))
* **members:** redesign Invite people as single-field inline chip dialog ([#5700](https://github.com/open-artifacts-ai/open-artifacts/issues/5700)) ([#5730](https://github.com/open-artifacts-ai/open-artifacts/issues/5730)) ([e1505af](https://github.com/open-artifacts-ai/open-artifacts/commit/e1505af94c83e9db5426e59040c4638c78ecee07))

## [0.631.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.630.0...v0.631.0) (2026-12-23)


### Features

* **billing:** dynamic grandfathered subscription pricing display and bound checkout quotes ([#5702](https://github.com/open-artifacts-ai/open-artifacts/issues/5702)) ([#5721](https://github.com/open-artifacts-ai/open-artifacts/issues/5721)) ([fb23620](https://github.com/open-artifacts-ai/open-artifacts/commit/fb2362076e6671c9657ed48665f4311779d31bdb))

## [0.630.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.629.0...v0.630.0) (2026-12-23)


### Features

* **inbox:** add query-scoped bulk triage and total matching count ([#5708](https://github.com/open-artifacts-ai/open-artifacts/issues/5708) Slice 1) ([#5713](https://github.com/open-artifacts-ai/open-artifacts/issues/5713)) ([686d5f5](https://github.com/open-artifacts-ai/open-artifacts/commit/686d5f51236a62007f47573bdcf9990e1efb8175))

## [0.629.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.628.3...v0.629.0) (2026-12-23)


### Features

* **landing,docs:** refresh landing sections, Kimi Code setup, Assistant, Slides and config guides ([#1457](https://github.com/open-artifacts-ai/open-artifacts/issues/1457)) ([#5712](https://github.com/open-artifacts-ai/open-artifacts/issues/5712)) ([978e39f](https://github.com/open-artifacts-ai/open-artifacts/commit/978e39f183732001990708167f85dfee9d59b52a))

## [0.628.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.628.2...v0.628.3) (2026-12-23)


### Bug Fixes

* **desktop:** sync Appearance to Desktop chrome and Settings panel ([#5703](https://github.com/open-artifacts-ai/open-artifacts/issues/5703)) ([#5707](https://github.com/open-artifacts-ai/open-artifacts/issues/5707)) ([cafdb28](https://github.com/open-artifacts-ai/open-artifacts/commit/cafdb280ea972ea14dd40d42cebbf2e0548e0ab9))

## [0.628.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.628.1...v0.628.2) (2026-12-23)


### Bug Fixes

* **billing:** refresh the plan after Checkout, answer subscription_exists, read the portal body ([#5696](https://github.com/open-artifacts-ai/open-artifacts/issues/5696)) ([2238614](https://github.com/open-artifacts-ai/open-artifacts/commit/2238614fae94522b2ffba75cf324d5f7372a8a89))
* **comments:** keep a role's avatar when its hub answers late ([#5687](https://github.com/open-artifacts-ai/open-artifacts/issues/5687)) ([#5698](https://github.com/open-artifacts-ai/open-artifacts/issues/5698)) ([5144d57](https://github.com/open-artifacts-ai/open-artifacts/commit/5144d5761610dc3135bca6e24a395516b3e6c405))
* **viewer:** dismiss the viewer popover with a press on the artifact ([#5688](https://github.com/open-artifacts-ai/open-artifacts/issues/5688)) ([#5695](https://github.com/open-artifacts-ai/open-artifacts/issues/5695)) ([40beefb](https://github.com/open-artifacts-ai/open-artifacts/commit/40beefb45d52b364909cffe616eae35df424c2c1))

## [0.628.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.628.0...v0.628.1) (2026-12-23)


### Bug Fixes

* **viewer:** let an untouched Slides deck reload, hold Reload only for unsaved edits ([#5685](https://github.com/open-artifacts-ai/open-artifacts/issues/5685)) ([#5693](https://github.com/open-artifacts-ai/open-artifacts/issues/5693)) ([59f7b1d](https://github.com/open-artifacts-ai/open-artifacts/commit/59f7b1d028e75af346801ff58634171d96518e38))

## [0.628.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.627.0...v0.628.0) (2026-12-23)


### Features

* **slides:** add real-iframe spatial editing overlays and scaled filmstrip thumbnails ([#5257](https://github.com/open-artifacts-ai/open-artifacts/issues/5257)) ([#5690](https://github.com/open-artifacts-ai/open-artifacts/issues/5690)) ([e5c9291](https://github.com/open-artifacts-ai/open-artifacts/commit/e5c92919453d6cfd16e47d845075a463d6e69f24))

## [0.627.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.626.0...v0.627.0) (2026-12-23)


### Features

* **ai:** reserve wall-clock and work budget for no-tools finish pass with deterministic fallback ([#5664](https://github.com/open-artifacts-ai/open-artifacts/issues/5664) Slice 3) ([#5686](https://github.com/open-artifacts-ai/open-artifacts/issues/5686)) ([91b7f15](https://github.com/open-artifacts-ai/open-artifacts/commit/91b7f159ce8e088933790a25b7ddefde4654b895))

## [0.626.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.625.0...v0.626.0) (2026-12-23)


### Features

* **ai,mcp:** unified 32 KB windowed get_artifact, raw-default find, and DO SQLite turn scratchpad ([#5664](https://github.com/open-artifacts-ai/open-artifacts/issues/5664) Slices 2A+2B) ([#5682](https://github.com/open-artifacts-ai/open-artifacts/issues/5682)) ([6ce5db0](https://github.com/open-artifacts-ai/open-artifacts/commit/6ce5db094c4b42d9dd3a0745fbe5cd1ed35fc382))


### Bug Fixes

* **chat:** drop retired Page Chat D1 tables ([#4651](https://github.com/open-artifacts-ai/open-artifacts/issues/4651) Slice 2) ([#5342](https://github.com/open-artifacts-ai/open-artifacts/issues/5342)) ([50e33ee](https://github.com/open-artifacts-ai/open-artifacts/commit/50e33eeb53605a89cf2850876dcd5e202b8aa3d3))

## [0.625.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.624.0...v0.625.0) (2026-12-23)


### Features

* **mcp,ai:** OA Instance Config MCP with default @Assistant access behind mcp.instance_config ([#5431](https://github.com/open-artifacts-ai/open-artifacts/issues/5431)) ([#5674](https://github.com/open-artifacts-ai/open-artifacts/issues/5674)) ([303306b](https://github.com/open-artifacts-ai/open-artifacts/commit/303306bf6aec9bf39e4a7ce625ba58363740cf17))

## [0.624.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.623.1...v0.624.0) (2026-12-23)


### Features

* **memory,analytics:** add recall_mode/hit_bucket MCP telemetry ([#5166](https://github.com/open-artifacts-ai/open-artifacts/issues/5166) Slice 1) ([#5678](https://github.com/open-artifacts-ai/open-artifacts/issues/5678)) ([517447a](https://github.com/open-artifacts-ai/open-artifacts/commit/517447a607b080794b9eed5f57d5e4b697ef0861))

## [0.623.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.623.0...v0.623.1) (2026-12-23)


### Bug Fixes

* **bus:** allow 0664 group-writable git worktree metadata on Linux ([#5675](https://github.com/open-artifacts-ai/open-artifacts/issues/5675)) ([#5676](https://github.com/open-artifacts-ai/open-artifacts/issues/5676)) ([029f4de](https://github.com/open-artifacts-ai/open-artifacts/commit/029f4dedcb1fac61f5bfa88ea68fc24db99f9a1f))

## [0.623.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.622.1...v0.623.0) (2026-12-22)


### Features

* **ai:** unify @Assistant turn accounting and split context/work budgets ([#5664](https://github.com/open-artifacts-ai/open-artifacts/issues/5664) Slice 1) ([#5672](https://github.com/open-artifacts-ai/open-artifacts/issues/5672)) ([0642b36](https://github.com/open-artifacts-ai/open-artifacts/commit/0642b36ca88d972b2316f154d3cb0d79abf04e4d))

## [0.622.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.622.0...v0.622.1) (2026-12-22)


### Bug Fixes

* **ai:** share the MCP schema formatter after narrowing Assistant tools ([#5671](https://github.com/open-artifacts-ai/open-artifacts/issues/5671)) ([6054076](https://github.com/open-artifacts-ai/open-artifacts/commit/6054076758944d26d6e2ceab0c6d029a61b54a31))

## [0.622.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.621.0...v0.622.0) (2026-12-22)


### Features

* **library,ai:** add Library Assistant v6 floating pill, conversation, and drafting ([#5665](https://github.com/open-artifacts-ai/open-artifacts/issues/5665)) ([c6f444e](https://github.com/open-artifacts-ai/open-artifacts/commit/c6f444e6da7df544d86c52c00accbeff7e2d03f5))


### Bug Fixes

* **ios:** add one-tap Notify toggle in composer to opt out of @Assistant ([#5657](https://github.com/open-artifacts-ai/open-artifacts/issues/5657)) ([5b49ecf](https://github.com/open-artifacts-ai/open-artifacts/commit/5b49ecf220836267f5732d367633030b3298c1f6)), closes [#5649](https://github.com/open-artifacts-ai/open-artifacts/issues/5649)

## [0.621.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.620.2...v0.621.0) (2026-12-22)


### Features

* **mcp:** align MCP tool descriptions, annotations, and schemas for connector directories ([#5661](https://github.com/open-artifacts-ai/open-artifacts/issues/5661)) ([#5667](https://github.com/open-artifacts-ai/open-artifacts/issues/5667)) ([17961fc](https://github.com/open-artifacts-ai/open-artifacts/commit/17961fc7e0c9da84adfa75ddb1ab5d1ecf9b5667))

## [0.620.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.620.1...v0.620.2) (2026-12-22)


### Bug Fixes

* **bus:** allow user-confirmed role takeover from offline sessions and fix offline copy ([#5663](https://github.com/open-artifacts-ai/open-artifacts/issues/5663)) ([fa58c2d](https://github.com/open-artifacts-ai/open-artifacts/commit/fa58c2d7f760aaf181638ca364d08b919905c0d4))

## [0.620.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.620.0...v0.620.1) (2026-12-22)


### Bug Fixes

* **mobile:** keep Comments sheet and reply composer above iOS keyboard on viewport snap-back ([#5659](https://github.com/open-artifacts-ai/open-artifacts/issues/5659)) ([91b482c](https://github.com/open-artifacts-ai/open-artifacts/commit/91b482cf52b22855298e72acfc3b4ea17d3a5d5f))

## [0.620.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.619.0...v0.620.0) (2026-12-22)


### Features

* **ai:** stage private Memory suggestions through the shared review tool ([#5654](https://github.com/open-artifacts-ai/open-artifacts/issues/5654)) ([332f02a](https://github.com/open-artifacts-ai/open-artifacts/commit/332f02a78fefb89e366e6aa67d390dfa5f857ac9))


### Bug Fixes

* **comments:** keep WhoIsNotified dropdown usable on mobile web and compact composer ([#5652](https://github.com/open-artifacts-ai/open-artifacts/issues/5652)) ([989a121](https://github.com/open-artifacts-ai/open-artifacts/commit/989a121f350a7711b50b03fb5d8950b58e69b9a6))
* **ios:** support notifyPageAgent opt-out and thread agent mute in OpenArtifactsCore ([#5651](https://github.com/open-artifacts-ai/open-artifacts/issues/5651)) ([b982b5a](https://github.com/open-artifacts-ai/open-artifacts/commit/b982b5a30373c442959121d59028563fea384480)), closes [#5649](https://github.com/open-artifacts-ai/open-artifacts/issues/5649)

## [0.619.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.618.0...v0.619.0) (2026-12-22)


### Features

* **local-scan,bus-cli:** add @oa/local-scan library and oa-bus scan subcommand ([#5643](https://github.com/open-artifacts-ai/open-artifacts/issues/5643) Slice 1) ([#5645](https://github.com/open-artifacts-ai/open-artifacts/issues/5645)) ([78995c2](https://github.com/open-artifacts-ai/open-artifacts/commit/78995c271d329682a1567ca72fbfccf04eb9aad6))

## [0.618.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.617.3...v0.618.0) (2026-12-22)


### Features

* **memory,onboarding:** add batched private memory proposals API and distillation ([#5643](https://github.com/open-artifacts-ai/open-artifacts/issues/5643) Slice 2) ([#5647](https://github.com/open-artifacts-ai/open-artifacts/issues/5647)) ([2034683](https://github.com/open-artifacts-ai/open-artifacts/commit/20346833db6fd35dd00dc682432a76672b17a2f8))

## [0.617.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.617.2...v0.617.3) (2026-12-22)


### Bug Fixes

* **ai:** accept the advertised description when creating Slides ([#5646](https://github.com/open-artifacts-ai/open-artifacts/issues/5646)) ([c1aea55](https://github.com/open-artifacts-ai/open-artifacts/commit/c1aea559a81258a1782edde3f9b730934bc15d96))

## [0.617.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.617.1...v0.617.2) (2026-12-22)


### Bug Fixes

* **ai:** accept equivalent Slides inputs and bound rejected retries ([#5642](https://github.com/open-artifacts-ai/open-artifacts/issues/5642)) ([ee65d62](https://github.com/open-artifacts-ai/open-artifacts/commit/ee65d62cff5d256ab9e97049a6d66db3e7d54b47))

## [0.617.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.617.0...v0.617.1) (2026-12-22)


### Bug Fixes

* **ai:** show a valid Slides manifest and a safe correction on invalid input ([#5638](https://github.com/open-artifacts-ai/open-artifacts/issues/5638)) ([044eb0c](https://github.com/open-artifacts-ai/open-artifacts/commit/044eb0cb0f0f295a4660b14e255302b76a4e453a))

## [0.617.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.616.2...v0.617.0) (2026-12-22)


### Features

* **bus,connectors:** support the standalone Kimi Code CLI ([#5637](https://github.com/open-artifacts-ai/open-artifacts/issues/5637)) ([1ee84c1](https://github.com/open-artifacts-ai/open-artifacts/commit/1ee84c14ebb531b98c4d356760d75aac69707a0c))

## [0.616.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.616.1...v0.616.2) (2026-12-22)


### Bug Fixes

* **db:** drop retired assistant_watches tables and sweep assistant_watch effects ([#5634](https://github.com/open-artifacts-ai/open-artifacts/issues/5634)) ([27e9dd3](https://github.com/open-artifacts-ai/open-artifacts/commit/27e9dd32d5fd23caabda3a2ef961010139fe908b))

## [0.616.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.616.0...v0.616.1) (2026-12-22)


### Bug Fixes

* **bus-daemon:** fence agent_ok and hello_ok in lanes-carry test ([#5631](https://github.com/open-artifacts-ai/open-artifacts/issues/5631)) ([11bbc9b](https://github.com/open-artifacts-ai/open-artifacts/commit/11bbc9b8d2804187a819c14b0518b5238a227760))
* **e2e:** verify T19 viewer permissions on both navigation layouts ([#5632](https://github.com/open-artifacts-ai/open-artifacts/issues/5632)) ([3d45d2a](https://github.com/open-artifacts-ai/open-artifacts/commit/3d45d2a9ec9e63dcc191e6597adda0895e992dc8))

## [0.616.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.615.0...v0.616.0) (2026-12-22)


### Features

* **ci:** add the public contract verdict gate in observation mode ([#5626](https://github.com/open-artifacts-ai/open-artifacts/issues/5626)) ([013f7b6](https://github.com/open-artifacts-ai/open-artifacts/commit/013f7b6cd28ab0e5f2f49eaede23c08fcb52c635))
* **provisioning-contract:** export mock-parity for Node-pure contract tests ([#5628](https://github.com/open-artifacts-ai/open-artifacts/issues/5628)) ([516a507](https://github.com/open-artifacts-ai/open-artifacts/commit/516a5072be44ed4ec349c4ddd7f4ae0196c39d5e))


### Bug Fixes

* **release:** retry refused uploads and let later releases prove alerts ([#5627](https://github.com/open-artifacts-ai/open-artifacts/issues/5627)) ([e2da628](https://github.com/open-artifacts-ai/open-artifacts/commit/e2da628c7c87999cf915c28f87441cd21ae13087))

## [0.615.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.614.2...v0.615.0) (2026-12-22)


### Features

* **auth:** allow guests with Editor access to edit on self-hosted installs ([#5619](https://github.com/open-artifacts-ai/open-artifacts/issues/5619)) ([#5623](https://github.com/open-artifacts-ai/open-artifacts/issues/5623)) ([c9a745e](https://github.com/open-artifacts-ai/open-artifacts/commit/c9a745e633ee57e21ffcce39c599460413fabe39))

## [0.614.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.614.1...v0.614.2) (2026-12-21)


### Bug Fixes

* **ai:** remove @Assistant background watches (ai.assistant_watches) ([#5620](https://github.com/open-artifacts-ai/open-artifacts/issues/5620)) ([#5622](https://github.com/open-artifacts-ai/open-artifacts/issues/5622)) ([52c53a0](https://github.com/open-artifacts-ai/open-artifacts/commit/52c53a02d7972c57e0867f3dd537987032d9d52b))

## [0.614.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.614.0...v0.614.1) (2026-12-21)


### Bug Fixes

* **ai:** reduce prepaid shares proportionally while protecting active holds ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5618](https://github.com/open-artifacts-ai/open-artifacts/issues/5618)) ([9e776d8](https://github.com/open-artifacts-ai/open-artifacts/commit/9e776d82fea9d8d1f5cbd249c110e2c5a01e1f1f))

## [0.614.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.613.0...v0.614.0) (2026-12-21)


### Features

* **ai:** show the private denial only below the matching comment reply ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5603](https://github.com/open-artifacts-ai/open-artifacts/issues/5603)) ([2907ce7](https://github.com/open-artifacts-ai/open-artifacts/commit/2907ce72000811f30b4e7ca3c38785211221db8e))

## [0.613.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.612.0...v0.613.0) (2026-12-21)


### Features

* **ai:** show exact personal credits in the comment mention menu ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5601](https://github.com/open-artifacts-ai/open-artifacts/issues/5601)) ([5287d13](https://github.com/open-artifacts-ai/open-artifacts/commit/5287d13981504a831177952f9bc02510c89b160d))

## [0.612.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.611.0...v0.612.0) (2026-12-21)


### Features

* **ai:** explain missed background work privately in Inbox and For You ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5608](https://github.com/open-artifacts-ai/open-artifacts/issues/5608)) ([e4f95f3](https://github.com/open-artifacts-ai/open-artifacts/commit/e4f95f306162576b67cd7b76baa8aaf8a1540edc))

## [0.611.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.610.0...v0.611.0) (2026-12-21)


### Features

* **ai:** preserve prompts and show private member credits in Ask and Draft ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5599](https://github.com/open-artifacts-ai/open-artifacts/issues/5599)) ([e28cb43](https://github.com/open-artifacts-ai/open-artifacts/commit/e28cb4316fd23a8fd1599ebe616cf062805116bc))

## [0.610.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.609.0...v0.610.0) (2026-12-21)


### Features

* **ai:** restrict historical continuation reasons to the recipient’s Inbox ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5607](https://github.com/open-artifacts-ai/open-artifacts/issues/5607)) ([1595b2d](https://github.com/open-artifacts-ai/open-artifacts/commit/1595b2dee5a2053e31bc4039e5807c6df0aaba93))

## [0.609.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.608.0...v0.609.0) (2026-12-21)


### Features

* **ai:** show each member their private Assistant allowance ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5596](https://github.com/open-artifacts-ai/open-artifacts/issues/5596)) ([d352e4b](https://github.com/open-artifacts-ai/open-artifacts/commit/d352e4bbf2ef628a9e639352de6dc24584792608))

## [0.608.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.607.0...v0.608.0) (2026-12-21)


### Features

* **ai:** review prepaid credit assignments in Plan and billing ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5594](https://github.com/open-artifacts-ai/open-artifacts/issues/5594)) ([a5bc0b8](https://github.com/open-artifacts-ai/open-artifacts/commit/a5bc0b8270cd7b669a402bd1b79d5b48b7e27bde))
* **ai:** send private comment credit denials only to the requesting member ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5600](https://github.com/open-artifacts-ai/open-artifacts/issues/5600)) ([8424261](https://github.com/open-artifacts-ai/open-artifacts/commit/84242610e1969706402119ae050451d96bdbea7f))


### Bug Fixes

* **ai:** preserve saved answers and watches on member credit refusals ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5605](https://github.com/open-artifacts-ai/open-artifacts/issues/5605)) ([d711fd6](https://github.com/open-artifacts-ai/open-artifacts/commit/d711fd679df550a8d81f7d3953706965d6278bbf))

## [0.607.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.606.0...v0.607.0) (2026-12-21)


### Features

* **ai:** show only personal credit availability and keep shared errors private ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5590](https://github.com/open-artifacts-ai/open-artifacts/issues/5590)) ([7b61e66](https://github.com/open-artifacts-ai/open-artifacts/commit/7b61e66ae381e8d07d5d0bd99ddeeec4cebc5d3f))

## [0.606.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.605.1...v0.606.0) (2026-12-21)


### Features

* **ai:** assign prepaid shares once from an owner session ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5587](https://github.com/open-artifacts-ai/open-artifacts/issues/5587)) ([cf276de](https://github.com/open-artifacts-ai/open-artifacts/commit/cf276de00402467f170edc6eeff390e04e745a46))

## [0.605.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.605.0...v0.605.1) (2026-12-21)


### Bug Fixes

* **ui:** sweep remaining 36-44px mobile button inflations and add CI guardrail ([#5589](https://github.com/open-artifacts-ai/open-artifacts/issues/5589)) ([#5598](https://github.com/open-artifacts-ai/open-artifacts/issues/5598)) ([2acf098](https://github.com/open-artifacts-ai/open-artifacts/commit/2acf0985f28aa850f6f1122073976ffa939f99b9))

## [0.605.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.604.0...v0.605.0) (2026-12-21)


### Features

* **ai:** review one watch in Inbox and recover lost answers by request ID ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5564](https://github.com/open-artifacts-ai/open-artifacts/issues/5564)) ([a0e91d5](https://github.com/open-artifacts-ai/open-artifacts/commit/a0e91d592411ae11037267798fc19a2914913866))

## [0.604.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.603.1...v0.604.0) (2026-12-21)


### Features

* **ai:** bind watch limits and single-watch stops to private owner decisions ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5561](https://github.com/open-artifacts-ai/open-artifacts/issues/5561)) ([9e2a198](https://github.com/open-artifacts-ai/open-artifacts/commit/9e2a19887c0d5bfd6eb4a9f8725e6d7044b1d909))
* **ai:** isolate per-member monthly and assigned prepaid credits ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5583](https://github.com/open-artifacts-ai/open-artifacts/issues/5583)) ([7976216](https://github.com/open-artifacts-ai/open-artifacts/commit/79762160886907cf06df796836cdf2b062a4c8e3))


### Bug Fixes

* **inbox:** compact mobile bulk bar to one row with 28px faces ([#5581](https://github.com/open-artifacts-ai/open-artifacts/issues/5581)) ([#5591](https://github.com/open-artifacts-ai/open-artifacts/issues/5591)) ([1f449bf](https://github.com/open-artifacts-ai/open-artifacts/commit/1f449bf5a06d0647942b0e6bb5a85977302ddf54))

## [0.603.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.603.0...v0.603.1) (2026-12-21)


### Bug Fixes

* **ai:** keep @Assistant universal and remove read-only handle input ([#5584](https://github.com/open-artifacts-ai/open-artifacts/issues/5584)) ([#5588](https://github.com/open-artifacts-ai/open-artifacts/issues/5588)) ([68725af](https://github.com/open-artifacts-ai/open-artifacts/commit/68725af833392763032117be4f6c966c4681b916))

## [0.603.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.602.0...v0.603.0) (2026-12-21)


### Features

* **ai:** store per-member credit limits and preserve existing balances ([#5579](https://github.com/open-artifacts-ai/open-artifacts/issues/5579)) ([#5582](https://github.com/open-artifacts-ai/open-artifacts/issues/5582)) ([cfd637d](https://github.com/open-artifacts-ai/open-artifacts/commit/cfd637de21d3aa653d7a594c77ea5d58b2dd91d2))

## [0.602.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.601.0...v0.602.0) (2026-12-21)


### Features

* **ai:** review teammate roles and page visibility in private Inbox ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5558](https://github.com/open-artifacts-ai/open-artifacts/issues/5558)) ([109d295](https://github.com/open-artifacts-ai/open-artifacts/commit/109d29554b585ec8e3590ee3b2f1e5861d230f2a))

## [0.601.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.600.0...v0.601.0) (2026-12-21)


### Features

* **ios:** Inbox, Library & Agents Web UX parity and native .searchable ([#5493](https://github.com/open-artifacts-ai/open-artifacts/issues/5493) Slice 2) ([#5568](https://github.com/open-artifacts-ai/open-artifacts/issues/5568)) ([a24ed97](https://github.com/open-artifacts-ai/open-artifacts/commit/a24ed97258eba2d312b5f8f42cdf3a246bc16225))

## [0.600.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.599.0...v0.600.0) (2026-12-21)


### Features

* **ai:** require a private owner decision before changing access ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5557](https://github.com/open-artifacts-ai/open-artifacts/issues/5557)) ([2ab06df](https://github.com/open-artifacts-ai/open-artifacts/commit/2ab06df35c1ad5c86e880697bc814f239bf8f6a0))
* **ios:** Appearance theme picker, Share Extension Liquid Glass & voice/a11y polish ([#5493](https://github.com/open-artifacts-ai/open-artifacts/issues/5493) Slice 4, [#4657](https://github.com/open-artifacts-ai/open-artifacts/issues/4657)) ([#5566](https://github.com/open-artifacts-ai/open-artifacts/issues/5566)) ([7d01428](https://github.com/open-artifacts-ai/open-artifacts/commit/7d0142886b9ded6d7ff7733c4c78c3505c5a2b8b))

## [0.599.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.598.0...v0.599.0) (2026-12-21)


### Features

* **ai:** review one Trash or Restore action with the real deadline in Inbox ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5552](https://github.com/open-artifacts-ai/open-artifacts/issues/5552)) ([81714e8](https://github.com/open-artifacts-ai/open-artifacts/commit/81714e8353657fdf4dd61e58bb1b27075a13e284))

## [0.598.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.597.0...v0.598.0) (2026-12-21)


### Features

* **ai:** require a separate owner decision for Trash and Restore ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5551](https://github.com/open-artifacts-ai/open-artifacts/issues/5551)) ([ff9c8ab](https://github.com/open-artifacts-ai/open-artifacts/commit/ff9c8ab20038b943ceca4899d88bb9114f3f6e1f))
* **ios:** adopt iOS 26 Liquid Glass and native SwiftUI navigation ([#5493](https://github.com/open-artifacts-ai/open-artifacts/issues/5493) Slice 1) ([#5563](https://github.com/open-artifacts-ai/open-artifacts/issues/5563)) ([8a15687](https://github.com/open-artifacts-ai/open-artifacts/commit/8a15687614a902b15546a9c9cdb88b2e893e0a56))

## [0.597.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.596.0...v0.597.0) (2026-12-21)


### Features

* **ai:** show every signer before private Inbox approval ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5547](https://github.com/open-artifacts-ai/open-artifacts/issues/5547)) ([b084473](https://github.com/open-artifacts-ai/open-artifacts/commit/b08447350acc5dc4816680da913330e167423bd7))

## [0.596.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.595.0...v0.596.0) (2026-12-21)


### Features

* **ai:** require distinct owner decisions for signing and withdrawal ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5546](https://github.com/open-artifacts-ai/open-artifacts/issues/5546)) ([5c4e10c](https://github.com/open-artifacts-ai/open-artifacts/commit/5c4e10c25128c0641893a1e28f55ce62f5704193))

## [0.595.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.594.0...v0.595.0) (2026-12-21)


### Features

* **ai:** review private page links and label changes in Inbox ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5543](https://github.com/open-artifacts-ai/open-artifacts/issues/5543)) ([93e197c](https://github.com/open-artifacts-ai/open-artifacts/commit/93e197c1fb45a95c7c35dfa15161723b46542a9f))

## [0.594.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.593.0...v0.594.0) (2026-12-21)


### Features

* **ai:** require one owner decision per private page link change ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5540](https://github.com/open-artifacts-ai/open-artifacts/issues/5540)) ([ce4a897](https://github.com/open-artifacts-ai/open-artifacts/commit/ce4a8979266f6e5740462e203287e8931c557265))

## [0.593.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.592.0...v0.593.0) (2026-12-21)


### Features

* **ai:** distinguish withdrawing an Ask from removing one placement in Inbox ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5533](https://github.com/open-artifacts-ai/open-artifacts/issues/5533)) ([cc21f50](https://github.com/open-artifacts-ai/open-artifacts/commit/cc21f50780c68d9867dbf0f57537f530654d2057))
* **ai:** validate private watch review sources and single-watch stops ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5560](https://github.com/open-artifacts-ai/open-artifacts/issues/5560)) ([124c0ff](https://github.com/open-artifacts-ai/open-artifacts/commit/124c0ff90eed22c50b2bdd9bb57cbcf87bff6258))

## [0.592.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.591.0...v0.592.0) (2026-12-21)


### Features

* **ai:** bind access approvals to atomic one-use receipts ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5556](https://github.com/open-artifacts-ai/open-artifacts/issues/5556)) ([8a53c75](https://github.com/open-artifacts-ai/open-artifacts/commit/8a53c753b323ec5e0b92afe9afa6781334467500))

## [0.591.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.590.0...v0.591.0) (2026-12-21)


### Features

* **ai:** bind read-only access previews to a single page and audience ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5553](https://github.com/open-artifacts-ai/open-artifacts/issues/5553)) ([01f4b72](https://github.com/open-artifacts-ai/open-artifacts/commit/01f4b723797231a358d1de497f66df7558bcf58e))
* **ai:** require a bound decision before withdrawing an Ask or removing a placement ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5532](https://github.com/open-artifacts-ai/open-artifacts/issues/5532)) ([41332a0](https://github.com/open-artifacts-ai/open-artifacts/commit/41332a070c7521ba57f40647c108bb0377e90883))


### Bug Fixes

* **flags:** remove overdue GA flags inbox.search_v2 and folders.enabled ([#5542](https://github.com/open-artifacts-ai/open-artifacts/issues/5542)) ([033b14c](https://github.com/open-artifacts-ai/open-artifacts/commit/033b14c1cc1dda42384ef8790604f86bbc5a8b2e))

## [0.590.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.589.0...v0.590.0) (2026-12-21)


### Features

* **ai:** show each typed field before one-use record deletion in Inbox ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5531](https://github.com/open-artifacts-ai/open-artifacts/issues/5531)) ([0c6dfef](https://github.com/open-artifacts-ai/open-artifacts/commit/0c6dfef2f4c7c72ef533592f04044c402f7aa525))


### Bug Fixes

* **ai:** bind reviewed Trash actions inside the existing write transaction ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5550](https://github.com/open-artifacts-ai/open-artifacts/issues/5550)) ([2744991](https://github.com/open-artifacts-ai/open-artifacts/commit/2744991cbeb66449a473a4823a51a1d20f686987))

## [0.589.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.588.0...v0.589.0) (2026-12-21)


### Features

* **ai:** bind a private record removal to an exact owner decision ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5530](https://github.com/open-artifacts-ai/open-artifacts/issues/5530)) ([1a389b0](https://github.com/open-artifacts-ai/open-artifacts/commit/1a389b0441ba9cbdacf7329482f60ded31423c88))
* **ai:** route bus role proposals to the owner without exposing a confirmation link ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5529](https://github.com/open-artifacts-ai/open-artifacts/issues/5529)) ([903c85e](https://github.com/open-artifacts-ai/open-artifacts/commit/903c85ef3f046efe1e243cf43cb0955c4ab082d1))
* **ai:** snapshot private signing requests for owner review ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5545](https://github.com/open-artifacts-ai/open-artifacts/issues/5545)) ([f90e470](https://github.com/open-artifacts-ai/open-artifacts/commit/f90e470ca93755ef7c337e4da00325566af9cf6d))


### Bug Fixes

* **ai:** guard Trash previews for private pages and empty personal folders ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5548](https://github.com/open-artifacts-ai/open-artifacts/issues/5548)) ([693d3de](https://github.com/open-artifacts-ai/open-artifacts/commit/693d3de6e3a15f87197f5d1f6f13b4a887681d3a))

## [0.588.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.587.1...v0.588.0) (2026-12-21)


### Features

* **ai:** review every Design label before one-use undo in Inbox ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5528](https://github.com/open-artifacts-ai/open-artifacts/issues/5528)) ([37e7110](https://github.com/open-artifacts-ai/open-artifacts/commit/37e711047f73bb061979c23733085790cf5468e9))

## [0.587.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.587.0...v0.587.1) (2026-12-21)


### Bug Fixes

* **ai:** guard private page attachments against changed links and access ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5536](https://github.com/open-artifacts-ai/open-artifacts/issues/5536)) ([32151c5](https://github.com/open-artifacts-ai/open-artifacts/commit/32151c5caa212bc56c3014225e42ba0365a48b11))

## [0.587.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.586.0...v0.587.0) (2026-12-21)


### Features

* **ai:** require a private owner preview for page and folder moves ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5534](https://github.com/open-artifacts-ai/open-artifacts/issues/5534)) ([2664277](https://github.com/open-artifacts-ai/open-artifacts/commit/266427732cc342fcb9fe8479745fc5c47c72ee6b))

## [0.586.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.585.0...v0.586.0) (2026-12-21)


### Features

* **ai:** bind native Design label undo to one exact owner approval ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5523](https://github.com/open-artifacts-ai/open-artifacts/issues/5523)) ([45ec7ef](https://github.com/open-artifacts-ai/open-artifacts/commit/45ec7efd9ae826df8e2ab3b2f8eff23355134d45))

## [0.585.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.584.1...v0.585.0) (2026-12-21)


### Features

* **ai:** route private version reviews to the owner’s Inbox ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5515](https://github.com/open-artifacts-ai/open-artifacts/issues/5515)) ([f26691b](https://github.com/open-artifacts-ai/open-artifacts/commit/f26691b93e15e388e51c59f4a21c9a73ac1e932c))


### Bug Fixes

* **ai:** guard withdrawal against a changed or answered Ask ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5524](https://github.com/open-artifacts-ai/open-artifacts/issues/5524)) ([e418f34](https://github.com/open-artifacts-ai/open-artifacts/commit/e418f34ddb067747ab405c7d03a7cb28c89a2d42))
* **flags:** remove overdue GA flags docs.suggesting_and_ask_bar and library.header_v2 ([#5525](https://github.com/open-artifacts-ai/open-artifacts/issues/5525)) ([89624b5](https://github.com/open-artifacts-ai/open-artifacts/commit/89624b5d2c8551b78282a6015c7b7c39f39e457c))

## [0.584.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.584.0...v0.584.1) (2026-12-21)


### Bug Fixes

* **ai:** refuse unbound record deletes and compare the entire reviewed record ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5519](https://github.com/open-artifacts-ai/open-artifacts/issues/5519)) ([818ee50](https://github.com/open-artifacts-ai/open-artifacts/commit/818ee5062c53f13ddf204cc346caaf1b99aa50e2))

## [0.584.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.583.1...v0.584.0) (2026-12-21)


### Features

* **ai:** bind version restores to a one-use private owner decision ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5514](https://github.com/open-artifacts-ai/open-artifacts/issues/5514)) ([2b642b4](https://github.com/open-artifacts-ai/open-artifacts/commit/2b642b43572b3c01c54b272aea114a7847d8a36f))
* **ai:** derive an exact Design label undo preview from the native receipt ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5516](https://github.com/open-artifacts-ai/open-artifacts/issues/5516)) ([dd36865](https://github.com/open-artifacts-ai/open-artifacts/commit/dd36865aaa27cd5acf9f2ebd1190ad3f4fa28ac8))

## [0.583.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.583.0...v0.583.1) (2026-12-21)


### Bug Fixes

* **flags:** remove overdue GA flags comments.ask_cards_v2 and asks.phase2 ([#5510](https://github.com/open-artifacts-ai/open-artifacts/issues/5510)) ([0748677](https://github.com/open-artifacts-ai/open-artifacts/commit/07486772a6eaeb8ec820ec8e838784bb5b89e20e))

## [0.583.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.582.0...v0.583.0) (2026-12-21)


### Features

* **ai:** guard private record creation with a same-turn read ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5512](https://github.com/open-artifacts-ai/open-artifacts/issues/5512)) ([3a068d1](https://github.com/open-artifacts-ai/open-artifacts/commit/3a068d1d0383bcd29ad6d9ded12f388ca85321b1))

## [0.582.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.581.0...v0.582.0) (2026-12-21)


### Features

* **ai:** expose scoped bus status through the shared catalog ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5504](https://github.com/open-artifacts-ai/open-artifacts/issues/5504)) ([fd4cdb2](https://github.com/open-artifacts-ai/open-artifacts/commit/fd4cdb2bb50774ff55708489c84fd82c6d636d11))

## [0.581.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.580.0...v0.581.0) (2026-12-21)


### Features

* **ai:** bind own-thread comment corrections to an observed revision ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5501](https://github.com/open-artifacts-ai/open-artifacts/issues/5501)) ([45c6d13](https://github.com/open-artifacts-ai/open-artifacts/commit/45c6d133d24c4f7a73fd560e1baaf724e259878f))

## [0.580.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.579.0...v0.580.0) (2026-12-21)


### Features

* **ai:** route verified comments and ordinary Asks through MCP ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5476](https://github.com/open-artifacts-ai/open-artifacts/issues/5476)) ([6a97a68](https://github.com/open-artifacts-ai/open-artifacts/commit/6a97a688d7547dbfd6faef0afb5d47a0bc8be872))
* **inbox:** review one Assistant Memory removal in private ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5459](https://github.com/open-artifacts-ai/open-artifacts/issues/5459)) ([630ede3](https://github.com/open-artifacts-ai/open-artifacts/commit/630ede36a84d21fce456a4f6a7f19ec73d23b3d1))


### Bug Fixes

* **ios:** fix real-device voice dictation crashes, audio session lifecycle & transcript loss ([#5496](https://github.com/open-artifacts-ai/open-artifacts/issues/5496)) ([5f5d58b](https://github.com/open-artifacts-ai/open-artifacts/commit/5f5d58bcc77891ebfdf03a49088d06e1e4b33884))

## [0.579.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.578.0...v0.579.0) (2026-12-21)


### Features

* **ai:** bind registered Design edits to single-use previews and sessions ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5492](https://github.com/open-artifacts-ai/open-artifacts/issues/5492)) ([7fb8833](https://github.com/open-artifacts-ai/open-artifacts/commit/7fb8833046ed1a9b128806a80a853e99ea7ee84a))


### Bug Fixes

* **ai:** recheck configuration access through shared MCP handlers ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429), [#5431](https://github.com/open-artifacts-ai/open-artifacts/issues/5431)) ([#5497](https://github.com/open-artifacts-ai/open-artifacts/issues/5497)) ([8e88c6b](https://github.com/open-artifacts-ai/open-artifacts/commit/8e88c6bab0587d98a574c56eb28bed1520457288))

## [0.578.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.577.0...v0.578.0) (2026-12-21)


### Features

* **ai:** bind a one-use private Ask to a single Memory revision ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5456](https://github.com/open-artifacts-ai/open-artifacts/issues/5456)) ([46639f1](https://github.com/open-artifacts-ai/open-artifacts/commit/46639f1e8219625a31a8faf948b6e9892f02cbe1))
* **ai:** create private Designs through tool search ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5494](https://github.com/open-artifacts-ai/open-artifacts/issues/5494)) ([ee5db48](https://github.com/open-artifacts-ai/open-artifacts/commit/ee5db48a73b1ec2a61b1d572662481536a1a8c61))

## [0.577.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.576.0...v0.577.0) (2026-12-21)


### Features

* **ai:** deliver PDF exports to the signed-in requester only ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5479](https://github.com/open-artifacts-ai/open-artifacts/issues/5479)) ([e89c210](https://github.com/open-artifacts-ai/open-artifacts/commit/e89c210394a047ad8bb5ee9c1e4cffcd68aaa7e7))
* **ai:** route guarded folder creation and renaming through MCP ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5461](https://github.com/open-artifacts-ai/open-artifacts/issues/5461)) ([172b88c](https://github.com/open-artifacts-ai/open-artifacts/commit/172b88c8427a0ca442ba3802f76270f87db17b9c))
* **connectors:** static OAuth credentials and auth-broker relay for GitHub and Slack MCP presets ([#5482](https://github.com/open-artifacts-ai/open-artifacts/issues/5482)) ([68c350f](https://github.com/open-artifacts-ai/open-artifacts/commit/68c350f9cb60e835e9c038f66ef0fd5441aeae95))
* **legal:** publish Standard GDPR DPA (/dpa/) and AI ZDR disclosures ([#5489](https://github.com/open-artifacts-ai/open-artifacts/issues/5489)) ([9e6c996](https://github.com/open-artifacts-ai/open-artifacts/commit/9e6c996a47394a5922c73da165d611ebb1bf6b7b))


### Bug Fixes

* **ai:** cap watch starts per owner and share scheduled slots ([#5368](https://github.com/open-artifacts-ai/open-artifacts/issues/5368)) ([#5487](https://github.com/open-artifacts-ai/open-artifacts/issues/5487)) ([03b03ba](https://github.com/open-artifacts-ai/open-artifacts/commit/03b03ba740b697174271128f859e47f95935dd4d))
* **ai:** keep oversized tool previews within the encoded limit ([#5367](https://github.com/open-artifacts-ai/open-artifacts/issues/5367)) ([#5491](https://github.com/open-artifacts-ai/open-artifacts/issues/5491)) ([d6e8381](https://github.com/open-artifacts-ai/open-artifacts/commit/d6e83815cb8da2d74c8a72ebc1b72c71aca3cad1))

## [0.576.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.575.0...v0.576.0) (2026-12-21)


### Features

* **ai:** route private memory saves through scoped MCP handler ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5454](https://github.com/open-artifacts-ai/open-artifacts/issues/5454)) ([00a256d](https://github.com/open-artifacts-ai/open-artifacts/commit/00a256d491f8a9f3e33b18e4abf4b50c1dc552fc))
* **ai:** use the registered MCP handler for guarded live record updates ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5485](https://github.com/open-artifacts-ai/open-artifacts/issues/5485)) ([f9e070d](https://github.com/open-artifacts-ai/open-artifacts/commit/f9e070d3cb827b23fa93e0bbf5454cea3999c715))
* **self-host,docs:** document AI_GATEWAY_ID, Assistant, Connectors, Slides Live Present, Desktop Auto-Updates & update wrangler template ([#5469](https://github.com/open-artifacts-ai/open-artifacts/issues/5469)) ([f0daab4](https://github.com/open-artifacts-ai/open-artifacts/commit/f0daab42b8df2bf6c023f42a4d3a4584555537b2))


### Bug Fixes

* **ai:** suppress standalone watch acknowledgements and skip markers ([#5368](https://github.com/open-artifacts-ai/open-artifacts/issues/5368)) ([#5472](https://github.com/open-artifacts-ai/open-artifacts/issues/5472)) ([a57cb2c](https://github.com/open-artifacts-ai/open-artifacts/commit/a57cb2cff2d1a6d8b4e4b1802e56d776ad14512b))
* **asks:** remove redundant amber 'Approval hasn’t been sent.' banner ([#5478](https://github.com/open-artifacts-ai/open-artifacts/issues/5478)) ([16d4cf2](https://github.com/open-artifacts-ai/open-artifacts/commit/16d4cf289f80765a7eeccc464b920d0d3ae9f758))
* **comments:** show all non-resolved asks in Asks filter pill ([#5477](https://github.com/open-artifacts-ai/open-artifacts/issues/5477)) ([#5481](https://github.com/open-artifacts-ai/open-artifacts/issues/5481)) ([d0b87aa](https://github.com/open-artifacts-ai/open-artifacts/commit/d0b87aaa8eaf48945a852c66ef642d52ee49a554))

## [0.575.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.574.0...v0.575.0) (2026-12-21)


### Features

* **ai:** replace pending peer updates within one Assistant thread ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5468](https://github.com/open-artifacts-ai/open-artifacts/issues/5468)) ([d29b24d](https://github.com/open-artifacts-ai/open-artifacts/commit/d29b24df5a41cbc9c17283d963c488c7ddbf4527))

## [0.574.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.573.0...v0.574.0) (2026-12-21)


### Features

* **ai:** route private pages and complete bundle revisions through MCP ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5453](https://github.com/open-artifacts-ai/open-artifacts/issues/5453)) ([d6df349](https://github.com/open-artifacts-ai/open-artifacts/commit/d6df3499564b16f06df47e9ed20b58dc99d7b356))


### Bug Fixes

* **comments,bus:** settle queued/busy delivery status on in-thread agent reply ([#5458](https://github.com/open-artifacts-ai/open-artifacts/issues/5458)) ([d5f6a20](https://github.com/open-artifacts-ai/open-artifacts/commit/d5f6a208e4cf2ec97333d70ee99ae371e07ce1db))

## [0.573.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.572.0...v0.573.0) (2026-12-20)


### Features

* **ai:** add personal GitHub read access for self-hosted Assistant ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5444](https://github.com/open-artifacts-ai/open-artifacts/issues/5444)) ([86defa6](https://github.com/open-artifacts-ai/open-artifacts/commit/86defa6b4bce29eb6b33b8c34d14b19f98b22ac7))
* **ai:** share typed Live Doc operations and route edits through MCP ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5451](https://github.com/open-artifacts-ai/open-artifacts/issues/5451)) ([361857f](https://github.com/open-artifacts-ai/open-artifacts/commit/361857f2d399eca9de94ba039caf37b6cafca5e4))

## [0.572.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.571.0...v0.572.0) (2026-12-20)


### Features

* **ai:** require a private one-use Ask for each discovered connector write ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5448](https://github.com/open-artifacts-ai/open-artifacts/issues/5448)) ([deb53c1](https://github.com/open-artifacts-ai/open-artifacts/commit/deb53c1aa95de8198cb54ca48c95809930ae5ac9))
* **ai:** route reactions, thread status and Ask placement through MCP ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5441](https://github.com/open-artifacts-ai/open-artifacts/issues/5441)) ([94bd26c](https://github.com/open-artifacts-ai/open-artifacts/commit/94bd26cf946f998590b2b332d9efc0eaedfa2ba1))
* **dashboard,server:** OA Instance Config MCP UI slice 2 ([#5431](https://github.com/open-artifacts-ai/open-artifacts/issues/5431)) ([#5449](https://github.com/open-artifacts-ai/open-artifacts/issues/5449)) ([f26daa6](https://github.com/open-artifacts-ai/open-artifacts/commit/f26daa682c203a7b5f2f061ba6d0e94c0661f1c2))

## [0.571.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.570.1...v0.571.0) (2026-12-20)


### Features

* **ai:** expose scoped bus identity, away roster and private thread watch reads ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5440](https://github.com/open-artifacts-ai/open-artifacts/issues/5440)) ([657f9f2](https://github.com/open-artifacts-ai/open-artifacts/commit/657f9f258249367d8fbb5374e260f43c3ae789f9))


### Bug Fixes

* **ci:** cover delayed npm visibility on exact bus version reads ([#5446](https://github.com/open-artifacts-ai/open-artifacts/issues/5446)) ([19087e7](https://github.com/open-artifacts-ai/open-artifacts/commit/19087e745be805352c3aebefd618837bed9e0575))

## [0.570.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.570.0...v0.570.1) (2026-12-20)


### Bug Fixes

* **ai:** recheck connector revisions and expiry before execution ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5445](https://github.com/open-artifacts-ai/open-artifacts/issues/5445)) ([1742c75](https://github.com/open-artifacts-ai/open-artifacts/commit/1742c7550db4b2a3029c11a7c4e02bdbc65e5dae))

## [0.570.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.569.0...v0.570.0) (2026-12-20)


### Features

* **mcp,ai:** OA Instance Config MCP backend slice 1 behind mcp.instance_config ([#5431](https://github.com/open-artifacts-ai/open-artifacts/issues/5431)) ([#5433](https://github.com/open-artifacts-ai/open-artifacts/issues/5433)) ([9c077f8](https://github.com/open-artifacts-ai/open-artifacts/commit/9c077f8c7984687ef9fd1bf156b236483b7c4653))

## [0.569.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.568.0...v0.569.0) (2026-12-20)


### Features

* **ai:** route workspace and private reads through registered MCP handlers ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5438](https://github.com/open-artifacts-ai/open-artifacts/issues/5438)) ([7ecbfc5](https://github.com/open-artifacts-ai/open-artifacts/commit/7ecbfc5c4bceb717b7d32b46ae39c47239c497c6))

## [0.568.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.567.0...v0.568.0) (2026-12-20)


### Features

* **ai:** route workspace and connected tools through unified search ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5436](https://github.com/open-artifacts-ai/open-artifacts/issues/5436)) ([9f0deea](https://github.com/open-artifacts-ai/open-artifacts/commit/9f0deeaf27fd0fe72f33819d65d5d9a876595823))
* **ai:** share MCP and bus definitions for bounded tool search ([#5429](https://github.com/open-artifacts-ai/open-artifacts/issues/5429)) ([#5434](https://github.com/open-artifacts-ai/open-artifacts/issues/5434)) ([b40c74c](https://github.com/open-artifacts-ai/open-artifacts/commit/b40c74ccb5a306006cde6cea3e26b5d1bb32e350))

## [0.567.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.566.1...v0.567.0) (2026-12-20)


### Features

* **ai,viewer:** allow linking @Assistant and default unlinked pages when hosted AI is enabled ([#5428](https://github.com/open-artifacts-ai/open-artifacts/issues/5428)) ([08322e4](https://github.com/open-artifacts-ai/open-artifacts/commit/08322e40bcbf003b209507d13f49dfcc4e9c1ff5))

## [0.566.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.566.0...v0.566.1) (2026-12-20)


### Bug Fixes

* **ai:** add publish_artifact edits, persist writes at cap, raise async DO budget ([#5427](https://github.com/open-artifacts-ai/open-artifacts/issues/5427)) ([#5430](https://github.com/open-artifacts-ai/open-artifacts/issues/5430)) ([2bf6942](https://github.com/open-artifacts-ai/open-artifacts/commit/2bf694278be5d535669a5c2e097c7e091c047e75))

## [0.566.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.565.0...v0.566.0) (2026-12-20)


### Features

* **ai:** require a current live record and writer access for scalar updates ([#5391](https://github.com/open-artifacts-ai/open-artifacts/issues/5391)) ([#5403](https://github.com/open-artifacts-ai/open-artifacts/issues/5403)) ([d30704f](https://github.com/open-artifacts-ai/open-artifacts/commit/d30704f557e097e2962f193ddcb07cb71ced762a))

## [0.565.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.564.0...v0.565.0) (2026-12-20)


### Features

* **ai:** bind Design changes to single-use previews and exact versions ([#5391](https://github.com/open-artifacts-ai/open-artifacts/issues/5391)) ([#5401](https://github.com/open-artifacts-ai/open-artifacts/issues/5401)) ([5f73d38](https://github.com/open-artifacts-ai/open-artifacts/commit/5f73d38d046935a22b62bc0a00d87c8d16cbc7dd))


### Bug Fixes

* **billing,ai:** fail closed on legacy $5/$20 auto-reload packs ([#5420](https://github.com/open-artifacts-ai/open-artifacts/issues/5420)) ([#5422](https://github.com/open-artifacts-ai/open-artifacts/issues/5422)) ([58cf48b](https://github.com/open-artifacts-ai/open-artifacts/commit/58cf48b6e0e35c194ef9dc927deaeb21bd91b6ea))

## [0.564.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.563.0...v0.564.0) (2026-12-20)


### Features

* **contract:** export hosted flags and verify rollout invariants before merge ([#5381](https://github.com/open-artifacts-ai/open-artifacts/issues/5381)) ([1fd8e2c](https://github.com/open-artifacts-ai/open-artifacts/commit/1fd8e2c0fbd23f4c943e45f6ff78502794d093fd))

## [0.563.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.562.0...v0.563.0) (2026-12-20)


### Features

* **ai:** publish native Slides with private presenter notes ([#5391](https://github.com/open-artifacts-ai/open-artifacts/issues/5391)) ([#5400](https://github.com/open-artifacts-ai/open-artifacts/issues/5400)) ([dcc68ab](https://github.com/open-artifacts-ai/open-artifacts/commit/dcc68abec6cac106c87fee85b0e5817c3df28b0d))

## [0.562.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.561.0...v0.562.0) (2026-12-20)


### Features

* **billing,pricing,ai:** adopt Offer v2 pricing, credits, packs, multipliers, and DPA + $0-overage caps ([#5416](https://github.com/open-artifacts-ai/open-artifacts/issues/5416)) ([e5a5e67](https://github.com/open-artifacts-ai/open-artifacts/commit/e5a5e672cbf15dba43d69deab979e8b97c6a7aee))


### Bug Fixes

* **ai,comments:** stop @Assistant from bouncing back after removal ([#5415](https://github.com/open-artifacts-ai/open-artifacts/issues/5415)) ([#5417](https://github.com/open-artifacts-ai/open-artifacts/issues/5417)) ([c4c4695](https://github.com/open-artifacts-ai/open-artifacts/commit/c4c469544adabe3d69bcd5385c2a028b627dbf92))

## [0.561.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.560.0...v0.561.0) (2026-12-20)


### Features

* **ai:** create folders and guard renames against concurrent changes ([#5391](https://github.com/open-artifacts-ai/open-artifacts/issues/5391)) ([#5399](https://github.com/open-artifacts-ai/open-artifacts/issues/5399)) ([9cfe60c](https://github.com/open-artifacts-ai/open-artifacts/commit/9cfe60c56ab2b6d45617834ced3caa001ede6660))
* **ai:** deliver bounded event updates for explicit watches ([#5368](https://github.com/open-artifacts-ai/open-artifacts/issues/5368)) ([#5397](https://github.com/open-artifacts-ai/open-artifacts/issues/5397)) ([4abe987](https://github.com/open-artifacts-ai/open-artifacts/commit/4abe987f5c70ac32ab5f2b6126f61e9fd4f4ba99))


### Bug Fixes

* **ai:** bind Draft with AI to one requested new page ([#5366](https://github.com/open-artifacts-ai/open-artifacts/issues/5366)) ([#5406](https://github.com/open-artifacts-ai/open-artifacts/issues/5406)) ([987e2db](https://github.com/open-artifacts-ai/open-artifacts/commit/987e2db6dfdea7b5a2719c01dc54821345731f58))

## [0.560.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.559.0...v0.560.0) (2026-12-20)


### Features

* **dashboard:** add hosted Assistant watch controls and recovery ([#5368](https://github.com/open-artifacts-ai/open-artifacts/issues/5368)) ([#5394](https://github.com/open-artifacts-ai/open-artifacts/issues/5394)) ([c924f0c](https://github.com/open-artifacts-ai/open-artifacts/commit/c924f0c47e40ce15ae9e053a91439d71e306d1c5))


### Bug Fixes

* **ai:** send the bound Assistant prompt as SDK instructions ([#5408](https://github.com/open-artifacts-ai/open-artifacts/issues/5408)) ([#5409](https://github.com/open-artifacts-ai/open-artifacts/issues/5409)) ([d9dc890](https://github.com/open-artifacts-ai/open-artifacts/commit/d9dc8902310a283e420a4a7dca885c44afd69230))

## [0.559.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.558.0...v0.559.0) (2026-12-20)


### Features

* **ai:** preserve page bundles with version-checked Assistant edits ([#5391](https://github.com/open-artifacts-ai/open-artifacts/issues/5391)) ([#5392](https://github.com/open-artifacts-ai/open-artifacts/issues/5392)) ([47f25df](https://github.com/open-artifacts-ai/open-artifacts/commit/47f25df9e7f6f4d83993140f3029db7b6b3402fd))

## [0.558.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.557.1...v0.558.0) (2026-12-20)


### Features

* **ai:** restrict hosted watch controls to verified tasks and owners ([#5368](https://github.com/open-artifacts-ai/open-artifacts/issues/5368)) ([#5388](https://github.com/open-artifacts-ai/open-artifacts/issues/5388)) ([9880633](https://github.com/open-artifacts-ai/open-artifacts/commit/988063386cfa3873a451e6d0451d3315192f7468))

## [0.557.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.557.0...v0.557.1) (2026-12-20)


### Bug Fixes

* **ai:** ground hosted Assistant turns in the active thread and report failures ([#5372](https://github.com/open-artifacts-ai/open-artifacts/issues/5372)) ([a9fdd57](https://github.com/open-artifacts-ai/open-artifacts/commit/a9fdd573a344d6235fe84c84f22927fc6422d2a9))

## [0.557.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.556.0...v0.557.0) (2026-12-20)


### Features

* **ai:** resume a thread once on Assistant’s verified Ask answer ([#5368](https://github.com/open-artifacts-ai/open-artifacts/issues/5368)) ([#5376](https://github.com/open-artifacts-ai/open-artifacts/issues/5376)) ([74e1fc9](https://github.com/open-artifacts-ai/open-artifacts/commit/74e1fc925491360b2a7805a640df0d1d843e9164))


### Bug Fixes

* **ai,wrangler:** fall back when AssistantAgent is unbound and restore v7 binding ([#5389](https://github.com/open-artifacts-ai/open-artifacts/issues/5389)) ([cea634f](https://github.com/open-artifacts-ai/open-artifacts/commit/cea634fd1061feead167457c76c8bee3ef9178ec))

## [0.556.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.555.1...v0.556.0) (2026-12-20)


### Features

* **ai,bus:** enable oa_bus peer messaging for hosted @Assistant ([#5370](https://github.com/open-artifacts-ai/open-artifacts/issues/5370)) ([49c10bb](https://github.com/open-artifacts-ai/open-artifacts/commit/49c10bb1c7af97f29464323c7058a80e355ed919))
* **ai:** persist owner watch limits and deduplicate events ([#5368](https://github.com/open-artifacts-ai/open-artifacts/issues/5368)) ([#5379](https://github.com/open-artifacts-ai/open-artifacts/issues/5379)) ([41a42ff](https://github.com/open-artifacts-ai/open-artifacts/commit/41a42ff7bb59284265bf142c52aa268d214fde65))


### Bug Fixes

* **release:** publish the bus only for changed bus packages ([#5380](https://github.com/open-artifacts-ai/open-artifacts/issues/5380)) ([4fcc5b3](https://github.com/open-artifacts-ai/open-artifacts/commit/4fcc5b3fd1ecc40805e1d90b6227bc9c7411c5e1))

## [0.555.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.555.0...v0.555.1) (2026-12-20)


### Bug Fixes

* **ci:** verify hosted library exports in native Node ([#5377](https://github.com/open-artifacts-ai/open-artifacts/issues/5377)) ([00b719e](https://github.com/open-artifacts-ai/open-artifacts/commit/00b719e60f0c86fee09ea222a578f373580ccdfd))

## [0.555.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.554.0...v0.555.0) (2026-12-20)


### Features

* **ai:** add nine scoped workspace reads for hosted Assistant ([#5367](https://github.com/open-artifacts-ai/open-artifacts/issues/5367)) ([#5373](https://github.com/open-artifacts-ai/open-artifacts/issues/5373)) ([87b5e90](https://github.com/open-artifacts-ai/open-artifacts/commit/87b5e90439be38d5521592ab988b625e34dc5b18))

## [0.554.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.553.0...v0.554.0) (2026-12-20)


### Features

* **desktop:** show all supported apps and T3 Code/Pi recovery in onboarding and connectors ([#5310](https://github.com/open-artifacts-ai/open-artifacts/issues/5310)) ([#5357](https://github.com/open-artifacts-ai/open-artifacts/issues/5357)) ([57aa252](https://github.com/open-artifacts-ai/open-artifacts/commit/57aa252129ee388b15838d7a311d376bd0912585))

## [0.553.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.552.6...v0.553.0) (2026-12-20)


### Features

* **ai:** enable multimodal image inputs for @Assistant ([#5365](https://github.com/open-artifacts-ai/open-artifacts/issues/5365)) ([83b6909](https://github.com/open-artifacts-ai/open-artifacts/commit/83b6909ae01061d4bb9cca5c4b1f087895a3549d))
* **viewer,ai:** default Ask Agent to the publisher, last pick or Assistant ([#5363](https://github.com/open-artifacts-ai/open-artifacts/issues/5363)) ([5c9b452](https://github.com/open-artifacts-ai/open-artifacts/commit/5c9b452ddbeeb7c0dbef92063ff67f3b55b2795b))


### Bug Fixes

* **ai,comments:** keep Assistant active in hosted threads without bus delivery ([#5364](https://github.com/open-artifacts-ai/open-artifacts/issues/5364)) ([9958f5c](https://github.com/open-artifacts-ai/open-artifacts/commit/9958f5c1c386ca07c551bdc75e056f39543479fd))
* **ai:** ship AssistantAgent v7 migration unbound first for [#1315](https://github.com/open-artifacts-ai/open-artifacts/issues/1315) two-step rollout ([#5369](https://github.com/open-artifacts-ai/open-artifacts/issues/5369)) ([950c879](https://github.com/open-artifacts-ai/open-artifacts/commit/950c8796d3431c381e63609d785dd49227cb3b1a))

## [0.552.6](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.552.5...v0.552.6) (2026-12-20)


### Bug Fixes

* **slides:** single-row slides footer with 28px controls and 44px hit targets ([#5274](https://github.com/open-artifacts-ai/open-artifacts/issues/5274)) ([#5351](https://github.com/open-artifacts-ai/open-artifacts/issues/5351)) ([d7b506e](https://github.com/open-artifacts-ai/open-artifacts/commit/d7b506ea75580dc30c5d8f1029bac2cf3779d58a))

## [0.552.5](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.552.4...v0.552.5) (2026-12-20)


### Bug Fixes

* **bus,desktop:** detect Windows connectors and install native bus hooks and launcher ([#5335](https://github.com/open-artifacts-ai/open-artifacts/issues/5335)) ([3e83c51](https://github.com/open-artifacts-ai/open-artifacts/commit/3e83c5137d42e9abbc4e72964a3be2752fb4321e))

## [0.552.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.552.3...v0.552.4) (2026-12-20)


### Bug Fixes

* **ui:** compact ask undo pill and remove mobile button height inflation ([#5352](https://github.com/open-artifacts-ai/open-artifacts/issues/5352)) ([8bc645d](https://github.com/open-artifacts-ai/open-artifacts/commit/8bc645d55787b22d3d4774c96d657097a69a6114))

## [0.552.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.552.2...v0.552.3) (2026-12-20)


### Bug Fixes

* **onboarding,email,landing:** remove internal guidance, label hosted mail and offer browser signup ([#5340](https://github.com/open-artifacts-ai/open-artifacts/issues/5340)) ([ac1fdc5](https://github.com/open-artifacts-ai/open-artifacts/commit/ac1fdc5b01f1604a951831241039c5d69f8290c4))
* **security:** harden browser 429, recall settlement/quotas, PKCE and prod CI ([#5311](https://github.com/open-artifacts-ai/open-artifacts/issues/5311)) ([#5336](https://github.com/open-artifacts-ai/open-artifacts/issues/5336)) ([d5df599](https://github.com/open-artifacts-ai/open-artifacts/commit/d5df599fa7b00c9440d99dd304e8a82cf0b21b22))

## [0.552.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.552.1...v0.552.2) (2026-12-20)


### Bug Fixes

* **chat:** retire Page Chat Drizzle declarations before the D1 drop ([#4651](https://github.com/open-artifacts-ai/open-artifacts/issues/4651)) ([#5341](https://github.com/open-artifacts-ai/open-artifacts/issues/5341)) ([36db7c1](https://github.com/open-artifacts-ai/open-artifacts/commit/36db7c18e314957b89f97a8383a534e416a50558))

## [0.552.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.552.0...v0.552.1) (2026-12-20)


### Bug Fixes

* **viewer:** restore golden ask color and compact mobile toolbar and filter pills ([#5339](https://github.com/open-artifacts-ai/open-artifacts/issues/5339)) ([5eebfc2](https://github.com/open-artifacts-ai/open-artifacts/commit/5eebfc29afee76749ecf1f8c10a994ad8ba97ac1))

## [0.552.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.551.0...v0.552.0) (2026-12-20)


### Features

* **slides:** Live Presentation UI, ?live=1 sync, join banner & phone remote ([#5256](https://github.com/open-artifacts-ai/open-artifacts/issues/5256)) ([#5272](https://github.com/open-artifacts-ai/open-artifacts/issues/5272)) ([0ddd5fd](https://github.com/open-artifacts-ai/open-artifacts/commit/0ddd5fd5a1f49eac846c7c9710bc8433c1e0d315))

## [0.551.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.550.0...v0.551.0) (2026-12-20)


### Features

* **slides:** real-time Live Presentation room & API behind slides.live_present ([#5256](https://github.com/open-artifacts-ai/open-artifacts/issues/5256) Slice 1) ([#5261](https://github.com/open-artifacts-ai/open-artifacts/issues/5261)) ([95daba1](https://github.com/open-artifacts-ai/open-artifacts/commit/95daba1b11a3746201948cc525ba05c2dc2d858e))

## [0.550.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.549.1...v0.550.0) (2026-12-20)


### Features

* **agents,ai:** add per-member hosted assistants and personal MCP connectors ([#5313](https://github.com/open-artifacts-ai/open-artifacts/issues/5313)) ([263f539](https://github.com/open-artifacts-ai/open-artifacts/commit/263f53934b6879d81983a3908587247842017ae8))


### Bug Fixes

* **bus-daemon:** detect in-process Codex writers and report busy turns ([#5279](https://github.com/open-artifacts-ai/open-artifacts/issues/5279)) ([c49d32d](https://github.com/open-artifacts-ai/open-artifacts/commit/c49d32dbe310ed09e32d3f07df3c66e3b85e8ca1))

## [0.549.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.549.0...v0.549.1) (2026-12-20)


### Bug Fixes

* **bus,server:** sync shared skills on instance switches and match decision IDs exactly ([#5322](https://github.com/open-artifacts-ai/open-artifacts/issues/5322)) ([6399ea5](https://github.com/open-artifacts-ai/open-artifacts/commit/6399ea58064faae9509ab42605c62fdfd59b4e80))

## [0.549.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.548.3...v0.549.0) (2026-12-20)


### Features

* **dashboard,ai:** add personal connectors and hosted write approvals ([#5312](https://github.com/open-artifacts-ai/open-artifacts/issues/5312)) ([1361e59](https://github.com/open-artifacts-ai/open-artifacts/commit/1361e5987d315e6bbb0cad03ff5596143b515ee3))


### Bug Fixes

* **bus-daemon:** filter invalid PIDs before ps -p on Linux ([#5276](https://github.com/open-artifacts-ai/open-artifacts/issues/5276)) ([#5278](https://github.com/open-artifacts-ai/open-artifacts/issues/5278)) ([1e72095](https://github.com/open-artifacts-ai/open-artifacts/commit/1e720951b1fe97c390aca9715cdecd9ddd45ad0e))
* **bus-protocol,server:** route subagent drafts and Asks through the linked parent ([#5319](https://github.com/open-artifacts-ai/open-artifacts/issues/5319)) ([333c0a2](https://github.com/open-artifacts-ai/open-artifacts/commit/333c0a231ab89690a9a3d5a4e60e84dacaf8c32e))
* **comments:** notify Assistant only on explicit mentions ([#5287](https://github.com/open-artifacts-ai/open-artifacts/issues/5287)) ([1d40e22](https://github.com/open-artifacts-ai/open-artifacts/commit/1d40e2226cf8e6405c827e81bfbb03356a564beb))
* **dashboard:** align artifact viewer, chrome, comments and asks with UI styleguide ([#5301](https://github.com/open-artifacts-ai/open-artifacts/issues/5301)) ([3380a73](https://github.com/open-artifacts-ai/open-artifacts/commit/3380a73349965bcfb9da3928c312455a697463cc))
* **dashboard:** align memory, sign-in, spaces, sharing and error pages with UI styleguide ([#5303](https://github.com/open-artifacts-ai/open-artifacts/issues/5303)) ([cef7ed6](https://github.com/open-artifacts-ai/open-artifacts/commit/cef7ed6b0cca6ef2cf11f9b343bf286f565a0918))
* **ui:** prevent horizontal scrolling in left navigation sidebar ([#5289](https://github.com/open-artifacts-ai/open-artifacts/issues/5289)) ([b6b0ba3](https://github.com/open-artifacts-ai/open-artifacts/commit/b6b0ba333d797c95a75e4f6d3fae06f2143e5503))

## [0.548.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.548.2...v0.548.3) (2026-12-20)


### Bug Fixes

* **desktop:** align desktop renderer UI with canonical styleguide ([#5299](https://github.com/open-artifacts-ai/open-artifacts/issues/5299)) ([372f593](https://github.com/open-artifacts-ai/open-artifacts/commit/372f59304335563fa7d0ecccebceccaa5d217bbe))
* **docs:** guard reload until the last edit is acknowledged ([#5296](https://github.com/open-artifacts-ai/open-artifacts/issues/5296)) ([19b849e](https://github.com/open-artifacts-ai/open-artifacts/commit/19b849eb9b8785c15ce08c5099e03fd69d280cab))

## [0.548.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.548.1...v0.548.2) (2026-12-20)


### Bug Fixes

* **bus:** default unmapped folders to main in multi-instance setups ([#5293](https://github.com/open-artifacts-ai/open-artifacts/issues/5293)) ([6aa891d](https://github.com/open-artifacts-ai/open-artifacts/commit/6aa891d0d3521b36b9d37c4e90c9fde035c7d6be))
* **comments:** keep newly submitted whole-page notes at top of comments list ([#5281](https://github.com/open-artifacts-ai/open-artifacts/issues/5281)) ([#5286](https://github.com/open-artifacts-ai/open-artifacts/issues/5286)) ([a83380d](https://github.com/open-artifacts-ai/open-artifacts/commit/a83380dd639164dfd56582091046387029cb9ca3))
* **slides:** keep real slide iframe visible and enable in-place text editing ([#5250](https://github.com/open-artifacts-ai/open-artifacts/issues/5250)) ([#5254](https://github.com/open-artifacts-ai/open-artifacts/issues/5254)) ([56cd663](https://github.com/open-artifacts-ai/open-artifacts/commit/56cd663fb4e126fd7eafabc28011aa0950257eff))

## [0.548.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.548.0...v0.548.1) (2026-12-20)


### Bug Fixes

* **bus-daemon,codex:** allow parallel read-only oa_bus calls in one Codex exec ([#5265](https://github.com/open-artifacts-ai/open-artifacts/issues/5265)) ([62f2842](https://github.com/open-artifacts-ai/open-artifacts/commit/62f28427bd773556c09aed3fa293a98c3578405a))
* **bus:** expose role ownership in self and clear stale transfer labels ([#5267](https://github.com/open-artifacts-ai/open-artifacts/issues/5267)) ([b89fb80](https://github.com/open-artifacts-ai/open-artifacts/commit/b89fb8051bd29cf9e751031053783f6d23e154c2))

## [0.548.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.547.0...v0.548.0) (2026-12-20)


### Features

* **desktop:** download signed stable updates and guard native restarts ([#5300](https://github.com/open-artifacts-ai/open-artifacts/issues/5300)) ([2b37379](https://github.com/open-artifacts-ai/open-artifacts/commit/2b3737994fec7780174bbda03eab045cb43798b0))


### Bug Fixes

* **dashboard:** align settings, billing, AI credits and audit log with UI styleguide ([#5297](https://github.com/open-artifacts-ai/open-artifacts/issues/5297)) ([20b6024](https://github.com/open-artifacts-ai/open-artifacts/commit/20b6024c7852a868b83d8de173f943d2fa2a521a))

## [0.547.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.546.1...v0.547.0) (2026-12-20)


### Features

* **dashboard:** apply compact Inbox sizing to Agents and profiles ([#5283](https://github.com/open-artifacts-ai/open-artifacts/issues/5283)) ([#5294](https://github.com/open-artifacts-ai/open-artifacts/issues/5294)) ([580fb31](https://github.com/open-artifacts-ai/open-artifacts/commit/580fb31640e3d41d0d5dfdebcf4b43196b293e02))


### Bug Fixes

* **ai:** raise Assistant turn limits and discourage searches for missing tools ([#5284](https://github.com/open-artifacts-ai/open-artifacts/issues/5284)) ([fe2d779](https://github.com/open-artifacts-ai/open-artifacts/commit/fe2d779d47e7461ed8e9430f4d73eabbabfae90f))

## [0.546.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.546.0...v0.546.1) (2026-12-20)


### Bug Fixes

* **asks:** forbid confirmation/dispatch replies on answered Ask cards ([#5264](https://github.com/open-artifacts-ai/open-artifacts/issues/5264)) ([#5268](https://github.com/open-artifacts-ai/open-artifacts/issues/5268)) ([8ba5ede](https://github.com/open-artifacts-ai/open-artifacts/commit/8ba5ede4a83b11d59d94371ef7c14f39463c7218))
* **push:** show resolved agent/role display name in push notifications ([#5269](https://github.com/open-artifacts-ai/open-artifacts/issues/5269)) ([#5270](https://github.com/open-artifacts-ai/open-artifacts/issues/5270)) ([a59935f](https://github.com/open-artifacts-ai/open-artifacts/commit/a59935f044439724f95bcf11b23ac7670cc63e66))

## [0.546.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.545.2...v0.546.0) (2026-12-20)


### Features

* **desktop:** upgrade titlebar pill to Unified Agents & Helper popover ([#5236](https://github.com/open-artifacts-ai/open-artifacts/issues/5236)) ([#5252](https://github.com/open-artifacts-ai/open-artifacts/issues/5252)) ([760456e](https://github.com/open-artifacts-ai/open-artifacts/commit/760456e7e04e255c3afab1dcf6e53c8b76d96c26))
* **inbox,comments:** mark resolving user's Inbox items Done on thread resolve ([#5258](https://github.com/open-artifacts-ai/open-artifacts/issues/5258)) ([#5260](https://github.com/open-artifacts-ai/open-artifacts/issues/5260)) ([53a1ccc](https://github.com/open-artifacts-ai/open-artifacts/commit/53a1ccc8f5da0b075b73057481a96646e754aeac))

## [0.545.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.545.1...v0.545.2) (2026-12-20)


### Bug Fixes

* **ai,comments:** deduplicate @Assistant in thread participants and render HostedAiMark in PartyFace ([#5253](https://github.com/open-artifacts-ai/open-artifacts/issues/5253)) ([#5255](https://github.com/open-artifacts-ai/open-artifacts/issues/5255)) ([0a84153](https://github.com/open-artifacts-ai/open-artifacts/commit/0a841539fb2afdd28bc0405d73842e6c215c0ac6))

## [0.545.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.545.0...v0.545.1) (2026-12-19)


### Bug Fixes

* **ai:** run async @Assistant turns in ArtifactRuntime DO with 120s budget and final synthesis ([#5246](https://github.com/open-artifacts-ai/open-artifacts/issues/5246)) ([#5248](https://github.com/open-artifacts-ai/open-artifacts/issues/5248)) ([8efa591](https://github.com/open-artifacts-ai/open-artifacts/commit/8efa5914e573fb18dfed05f045646c2eab174b71))
* **slides:** emit player-compatible Open Slide markup in starter Slides template ([#5249](https://github.com/open-artifacts-ai/open-artifacts/issues/5249)) ([#5251](https://github.com/open-artifacts-ai/open-artifacts/issues/5251)) ([ffe7f44](https://github.com/open-artifacts-ai/open-artifacts/commit/ffe7f44d964103eb136bedd3dcc6bf33dcaa6c1c))

## [0.545.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.544.0...v0.545.0) (2026-12-19)


### Features

* **desktop:** add 2-finger swipe navigation with edge arrow overlay and Cmd+Left/Right ([#5227](https://github.com/open-artifacts-ai/open-artifacts/issues/5227)) ([#5232](https://github.com/open-artifacts-ai/open-artifacts/issues/5232)) ([854cd8f](https://github.com/open-artifacts-ai/open-artifacts/commit/854cd8f8a285cadd35d8d9e7aa13ac915a94316f))

## [0.544.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.543.2...v0.544.0) (2026-12-19)


### Features

* **dashboard:** add Hosted Built-in Agent UX behind agents.hosted_ai ([#5213](https://github.com/open-artifacts-ai/open-artifacts/issues/5213)) ([#5237](https://github.com/open-artifacts-ai/open-artifacts/issues/5237)) ([79192f7](https://github.com/open-artifacts-ai/open-artifacts/commit/79192f72e81dfa238baa7860561e6e8315211733))

## [0.543.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.543.1...v0.543.2) (2026-12-19)


### Bug Fixes

* **desktop,settings:** land Desktop Settings on Account and match Web sub-tabs ([#5234](https://github.com/open-artifacts-ai/open-artifacts/issues/5234)) ([#5238](https://github.com/open-artifacts-ai/open-artifacts/issues/5238)) ([1f3fb3d](https://github.com/open-artifacts-ai/open-artifacts/commit/1f3fb3d5509594a805ab4bb5927f24aa3408b553))

## [0.543.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.543.0...v0.543.1) (2026-12-19)


### Bug Fixes

* **inbox:** remove redundant Reply pill from Updates inbox rows ([#5229](https://github.com/open-artifacts-ai/open-artifacts/issues/5229)) ([#5233](https://github.com/open-artifacts-ai/open-artifacts/issues/5233)) ([3708c0f](https://github.com/open-artifacts-ai/open-artifacts/commit/3708c0f3e6afbf2a7db92241d18ee677762d3b34))

## [0.543.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.542.1...v0.543.0) (2026-12-19)


### Features

* **agents,ai:** add hosted built-in agent runtime on Workers AI ([#5211](https://github.com/open-artifacts-ai/open-artifacts/issues/5211)) ([#5220](https://github.com/open-artifacts-ai/open-artifacts/issues/5220)) ([22d3615](https://github.com/open-artifacts-ai/open-artifacts/commit/22d36151fb8f7ebcfb380abeada2068921cdb62f))


### Bug Fixes

* **viewer:** auto-reload new versions after clicks and comments ([#5214](https://github.com/open-artifacts-ai/open-artifacts/issues/5214)) ([#5218](https://github.com/open-artifacts-ai/open-artifacts/issues/5218)) ([77f599f](https://github.com/open-artifacts-ai/open-artifacts/commit/77f599f4c6c4311f002516f9b7e0ace881d1e124))

## [0.542.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.542.0...v0.542.1) (2026-12-19)


### Bug Fixes

* **copy:** scrub Cloudflare and infra vendor mentions ([#5216](https://github.com/open-artifacts-ai/open-artifacts/issues/5216)) ([#5219](https://github.com/open-artifacts-ai/open-artifacts/issues/5219)) ([e4e45fb](https://github.com/open-artifacts-ai/open-artifacts/commit/e4e45fbf0c8fb9a2172cbe2766e46a5ec9a770d7))

## [0.542.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.541.4...v0.542.0) (2026-12-19)


### Features

* **billing,ai:** add hosted AI credit ledger, monthly allowances, and Stripe prepaid top-ups ([#5212](https://github.com/open-artifacts-ai/open-artifacts/issues/5212)) ([#5221](https://github.com/open-artifacts-ai/open-artifacts/issues/5221)) ([a7eb7ef](https://github.com/open-artifacts-ai/open-artifacts/commit/a7eb7ef74583d226444031ba0b068a802210ace5))
* **viewer:** show current version chip in TopNavV2 action cluster ([#5215](https://github.com/open-artifacts-ai/open-artifacts/issues/5215)) ([#5223](https://github.com/open-artifacts-ai/open-artifacts/issues/5223)) ([a436eca](https://github.com/open-artifacts-ai/open-artifacts/commit/a436ecaf6bb5860062baa2c4343cc84c97d65a33))

## [0.541.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.541.3...v0.541.4) (2026-12-19)


### Bug Fixes

* **desktop:** preserve partial memory connection, fix signup reopen/errors, and wire OpenCode/Windsurf/Windows restart ([#5201](https://github.com/open-artifacts-ai/open-artifacts/issues/5201)) ([28627bd](https://github.com/open-artifacts-ai/open-artifacts/commit/28627bd78d8f0f52dc381f5bba4aee092ce692c4))

## [0.541.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.541.2...v0.541.3) (2026-12-19)


### Bug Fixes

* **landing,docs:** enable v10 production deploy, authenticate/memoize desktopRelease, and update README ([#5199](https://github.com/open-artifacts-ai/open-artifacts/issues/5199)) ([6e4afaa](https://github.com/open-artifacts-ai/open-artifacts/commit/6e4afaaa1455bf6aec83bf75d41fa79b57e13e4f))

## [0.541.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.541.1...v0.541.2) (2026-12-19)


### Bug Fixes

* **ci,security:** isolate desktop signing, lockfile-pin landing wrangler, and wait for npm CDN propagation ([#5202](https://github.com/open-artifacts-ai/open-artifacts/issues/5202)) ([3b4a0d8](https://github.com/open-artifacts-ai/open-artifacts/commit/3b4a0d8aea5da5fe7cb5bfa91cc98e674f31e2b9))

## [0.541.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.541.0...v0.541.1) (2026-12-19)


### Bug Fixes

* **auth,security:** accurately disclose MCP and Memory access on /bus/approve and /mcp consent screens ([#5200](https://github.com/open-artifacts-ai/open-artifacts/issues/5200)) ([ea5f2bb](https://github.com/open-artifacts-ai/open-artifacts/commit/ea5f2bb0b41087e4c9cdc923ca0126397bc39fdb))

## [0.541.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.540.0...v0.541.0) (2026-12-19)


### Features

* **mcp,skill:** teach consistent semantic memory recall across MCP instructions and /skill.md ([#5164](https://github.com/open-artifacts-ai/open-artifacts/issues/5164)) ([#5167](https://github.com/open-artifacts-ai/open-artifacts/issues/5167)) ([712a73a](https://github.com/open-artifacts-ai/open-artifacts/commit/712a73a10e1d1b6bd0e3e926f1a3069fa3f9ca26))


### Bug Fixes

* **security:** enforce DO held_owners in memory_search and batch tenant recall purge ([#5203](https://github.com/open-artifacts-ai/open-artifacts/issues/5203)) ([0ba6b5f](https://github.com/open-artifacts-ai/open-artifacts/commit/0ba6b5fc378c851f5f40cf9406652982c772d790))

## [0.540.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.539.1...v0.540.0) (2026-12-19)


### Features

* **desktop:** reuse already-open tab when clicking a Desktop notification ([#5173](https://github.com/open-artifacts-ai/open-artifacts/issues/5173)) ([#5179](https://github.com/open-artifacts-ai/open-artifacts/issues/5179)) ([66cca9f](https://github.com/open-artifacts-ai/open-artifacts/commit/66cca9f207093a20fe4421bb2d86bf4d3a45bcd1))

## [0.539.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.539.0...v0.539.1) (2026-12-19)


### Bug Fixes

* **bus-daemon,test:** stabilize macOS hermes and Codex discovery tests ([#5079](https://github.com/open-artifacts-ai/open-artifacts/issues/5079), [#5018](https://github.com/open-artifacts-ai/open-artifacts/issues/5018)) ([#5175](https://github.com/open-artifacts-ai/open-artifacts/issues/5175)) ([3773022](https://github.com/open-artifacts-ai/open-artifacts/commit/37730229e836f5ef66196a89b902f4377b0e8656))
* **bus,security:** harden oa_bus.fetch framing, hasCommentRoute, neutralizeBody and refusal errors ([#5189](https://github.com/open-artifacts-ai/open-artifacts/issues/5189)) ([18733f9](https://github.com/open-artifacts-ai/open-artifacts/commit/18733f985d95e65b927df600143446be2a71cdbd))
* **directory:** enable /api/v1/directory/connect on hosted installs ([#4838](https://github.com/open-artifacts-ai/open-artifacts/issues/4838)) ([#5184](https://github.com/open-artifacts-ai/open-artifacts/issues/5184)) ([dad7bfd](https://github.com/open-artifacts-ai/open-artifacts/commit/dad7bfd34fd59285d59bb5614fc5d1865ed4171d))
* **onboarding,mcp:** allow /skill/*.md in robots.txt, fix Claude MCP login docs and bus_role_propose drift ([#5186](https://github.com/open-artifacts-ai/open-artifacts/issues/5186)) ([efd163e](https://github.com/open-artifacts-ai/open-artifacts/commit/efd163e9d37bca5049e3adaf87dae7c5a3d5c412))

## [0.539.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.538.0...v0.539.0) (2026-12-19)


### Features

* **memory,analytics:** add privacy-safe recall telemetry and tighten cold-start recall ([#5166](https://github.com/open-artifacts-ai/open-artifacts/issues/5166)) ([#5178](https://github.com/open-artifacts-ai/open-artifacts/issues/5178)) ([921f7cd](https://github.com/open-artifacts-ai/open-artifacts/commit/921f7cd99da5a6917c150b2ac7e0f0f6e4a5fa61))


### Bug Fixes

* **ci:** resolve recurring release-please npm job failures ([#5158](https://github.com/open-artifacts-ai/open-artifacts/issues/5158)) ([#5172](https://github.com/open-artifacts-ai/open-artifacts/issues/5172)) ([3bdb9b7](https://github.com/open-artifacts-ai/open-artifacts/commit/3bdb9b7f8b4dd1d5d414fe6c2c848369cdcbbd02))

## [0.538.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.537.1...v0.538.0) (2026-12-19)


### Features

* **bus:** instruct outgoing role holder to brief incoming agent on transfer ([#5177](https://github.com/open-artifacts-ai/open-artifacts/issues/5177)) ([#5180](https://github.com/open-artifacts-ai/open-artifacts/issues/5180)) ([e3d2356](https://github.com/open-artifacts-ai/open-artifacts/commit/e3d2356313f904d56a4a515b22866387cc3bc72e))


### Bug Fixes

* **auth:** mark GET /api/v1/bus/agent-profile interactive in route policy and hosted contract ([#5181](https://github.com/open-artifacts-ai/open-artifacts/issues/5181)) ([798cf45](https://github.com/open-artifacts-ai/open-artifacts/commit/798cf45c5158dff0a21165d29cc292d4ccd79a7f))
* **desktop,test:** eliminate Windows EBUSY/EPERM cleanup and timeout flakes ([#5174](https://github.com/open-artifacts-ai/open-artifacts/issues/5174)) ([3096b52](https://github.com/open-artifacts-ai/open-artifacts/commit/3096b52bb63d03b45ded5d230a266a2249451283))

## [0.537.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.537.0...v0.537.1) (2026-12-19)


### Bug Fixes

* **ci:** fix landing preview cleanup startup_failure on PR close ([#5170](https://github.com/open-artifacts-ai/open-artifacts/issues/5170)) ([#5171](https://github.com/open-artifacts-ai/open-artifacts/issues/5171)) ([4880155](https://github.com/open-artifacts-ai/open-artifacts/commit/4880155c442bb91c8c0a1d5efd09ea8002e453b6))

## [0.537.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.536.0...v0.537.0) (2026-12-19)


### Features

* **bus-cli:** prime SessionStart for Memory recall and check Memory MCP in doctor ([#5165](https://github.com/open-artifacts-ai/open-artifacts/issues/5165)) ([#5168](https://github.com/open-artifacts-ai/open-artifacts/issues/5168)) ([ac056fd](https://github.com/open-artifacts-ai/open-artifacts/commit/ac056fd18c06facb77d3d4658bde8df6f1779bed))
* **devex:** add scripts/check.sh, verify skill, and cloud Stop hook ([#5151](https://github.com/open-artifacts-ai/open-artifacts/issues/5151)) ([#5159](https://github.com/open-artifacts-ai/open-artifacts/issues/5159)) ([f9618b6](https://github.com/open-artifacts-ai/open-artifacts/commit/f9618b613dc20c138bbf9d55b7ac8561de5fb9db))
* **docs:** harden inline anchors, Free creation and commenting parity ([#5141](https://github.com/open-artifacts-ai/open-artifacts/issues/5141)) ([05ca4ba](https://github.com/open-artifacts-ai/open-artifacts/commit/05ca4ba9cdf278ce0fdfc881a5a9e008b5e9a418))


### Bug Fixes

* **bus-cli:** report Claude hook coverage and ignore automatic denials ([#5157](https://github.com/open-artifacts-ai/open-artifacts/issues/5157)) ([41f2330](https://github.com/open-artifacts-ai/open-artifacts/commit/41f233087fd0677add5fcc8d8372c4c837c6ef9a))
* **ci:** isolate landing previews and verify release sources before credentials ([#5156](https://github.com/open-artifacts-ai/open-artifacts/issues/5156)) ([2f46408](https://github.com/open-artifacts-ai/open-artifacts/commit/2f46408d551c8737778bdbbb3a8260af13f07ee3))
* **inbox:** count sidebar, Command Palette, and bell Inbox badge as needsYou + unreadUpdates ([#5161](https://github.com/open-artifacts-ai/open-artifacts/issues/5161)) ([#5163](https://github.com/open-artifacts-ai/open-artifacts/issues/5163)) ([e772834](https://github.com/open-artifacts-ai/open-artifacts/commit/e77283438d7722dd1b513b5033d51414a1950b1d))

## [0.536.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.535.3...v0.536.0) (2026-12-18)


### Features

* **agents:** unify Agents tables and open verified profiles from every tab ([#5139](https://github.com/open-artifacts-ai/open-artifacts/issues/5139)) ([6140298](https://github.com/open-artifacts-ai/open-artifacts/commit/614029831492d595521648e284b88e480089ada7))

## [0.535.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.535.2...v0.535.3) (2026-12-18)


### Bug Fixes

* **desktop,notifications:** add Desktop notifications settings card with local test ([#5143](https://github.com/open-artifacts-ai/open-artifacts/issues/5143)) ([84bb9bd](https://github.com/open-artifacts-ai/open-artifacts/commit/84bb9bd36213d8e33a8b742541751576e410b26f))

## [0.535.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.535.1...v0.535.2) (2026-12-18)


### Bug Fixes

* **shortcuts:** preserve native Ctrl+K on macOS in Quick Open and Live Docs ([#5128](https://github.com/open-artifacts-ai/open-artifacts/issues/5128)) ([933b0fb](https://github.com/open-artifacts-ai/open-artifacts/commit/933b0fb5e47976143b21529a315b106bd1b54f5c))

## [0.535.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.535.0...v0.535.1) (2026-12-18)


### Bug Fixes

* **desktop:** keep Find visible above the active workspace ([#5135](https://github.com/open-artifacts-ai/open-artifacts/issues/5135)) ([80d26f0](https://github.com/open-artifacts-ai/open-artifacts/commit/80d26f08bf7b6cddbc6f5b88f6fcc77ccf7eee45))
* **desktop:** retry native alerts, respect preferences and log delivery failures ([#5133](https://github.com/open-artifacts-ai/open-artifacts/issues/5133)) ([865822e](https://github.com/open-artifacts-ai/open-artifacts/commit/865822efea272de7c98aea44e7d131d42d5b607f))

## [0.535.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.534.5...v0.535.0) (2026-12-18)


### Features

* **desktop:** switch tabs with Cmd/Ctrl+1 through 9 ([#5125](https://github.com/open-artifacts-ai/open-artifacts/issues/5125)) ([794129b](https://github.com/open-artifacts-ai/open-artifacts/commit/794129b18db467aa5e2597526b21366e4be8020b))


### Bug Fixes

* **docs:** keep long Ask Agent names beside the edit badge ([#5129](https://github.com/open-artifacts-ai/open-artifacts/issues/5129)) ([9103ca9](https://github.com/open-artifacts-ai/open-artifacts/commit/9103ca9dfecf2f2e5b19641284142dffb717e147))
* **memory:** give MCP semantic recall four seconds and report stage timings ([#5134](https://github.com/open-artifacts-ai/open-artifacts/issues/5134)) ([1cbefe2](https://github.com/open-artifacts-ai/open-artifacts/commit/1cbefe2ccb8a602ee1ecd56250910a98987a1a97))

## [0.534.5](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.534.4...v0.534.5) (2026-12-18)


### Bug Fixes

* **desktop:** open the private folder with Desktop and helper diagnostics ([#5123](https://github.com/open-artifacts-ai/open-artifacts/issues/5123)) ([31b59fe](https://github.com/open-artifacts-ai/open-artifacts/commit/31b59fef7d1df548cb416dd83fb292b5b809cc9d))

## [0.534.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.534.3...v0.534.4) (2026-12-18)


### Bug Fixes

* **desktop:** show Syncing until the first folder scan completes ([#5111](https://github.com/open-artifacts-ai/open-artifacts/issues/5111)) ([3a5a6a5](https://github.com/open-artifacts-ai/open-artifacts/commit/3a5a6a568978f56eea3f49c9f38c0e74f95fc1b1))

## [0.534.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.534.2...v0.534.3) (2026-12-18)


### Bug Fixes

* **library:** remove Pinned and Needs my answer toolbar pills ([#5113](https://github.com/open-artifacts-ai/open-artifacts/issues/5113)) ([4e00da3](https://github.com/open-artifacts-ai/open-artifacts/commit/4e00da334bd0011ae80c8f54f6fc8854f2f1778a))

## [0.534.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.534.1...v0.534.2) (2026-12-18)


### Bug Fixes

* **dashboard:** close example previews on Escape and keep Library tabs visible and focused ([#5112](https://github.com/open-artifacts-ai/open-artifacts/issues/5112)) ([2e02874](https://github.com/open-artifacts-ai/open-artifacts/commit/2e0287451ffa5ee7c6b21d56460384ca306dfdba))

## [0.534.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.534.0...v0.534.1) (2026-12-18)


### Bug Fixes

* **desktop:** keep the Windows bus responsive during Codex and OpenCode verification ([#5096](https://github.com/open-artifacts-ai/open-artifacts/issues/5096)) ([3daee50](https://github.com/open-artifacts-ai/open-artifacts/commit/3daee50513a4c66f8770e79f6ae5814d1af2acc2))

## [0.534.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.533.4...v0.534.0) (2026-12-18)


### Features

* **viewer:** review agent actions and follow live runs ([#5034](https://github.com/open-artifacts-ai/open-artifacts/issues/5034)) ([#5098](https://github.com/open-artifacts-ai/open-artifacts/issues/5098)) ([3702d27](https://github.com/open-artifacts-ai/open-artifacts/commit/3702d270e0ac318cb302e73282e4b7140501b6d9))

## [0.533.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.533.3...v0.533.4) (2026-12-18)


### Bug Fixes

* **onboarding:** refresh the first Library page and correct copy and handle feedback ([#5095](https://github.com/open-artifacts-ai/open-artifacts/issues/5095)) ([87f253c](https://github.com/open-artifacts-ai/open-artifacts/commit/87f253c5dbdbc00815ad360dfbeab22197daeb46))

## [0.533.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.533.2...v0.533.3) (2026-12-18)


### Bug Fixes

* **e2e:** check the invited member’s first page by onboarding flag in T19 ([#5093](https://github.com/open-artifacts-ai/open-artifacts/issues/5093)) ([cf472e4](https://github.com/open-artifacts-ai/open-artifacts/commit/cf472e47b7d1044a57ecac214a87c37f07e27b96))
* **onboarding:** wait for an Artifacts client before crediting Desktop setup ([#5094](https://github.com/open-artifacts-ai/open-artifacts/issues/5094)) ([31f04be](https://github.com/open-artifacts-ai/open-artifacts/commit/31f04bed49612e719eca066689ee79782b39236d))

## [0.533.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.533.1...v0.533.2) (2026-12-18)


### Bug Fixes

* **asks:** keep action approval with the Ask author ([#5087](https://github.com/open-artifacts-ai/open-artifacts/issues/5087)) ([c619f0a](https://github.com/open-artifacts-ai/open-artifacts/commit/c619f0ac916316834481fa6f76aaefd849ed39ba))

## [0.533.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.533.0...v0.533.1) (2026-12-18)


### Bug Fixes

* **asks:** bound folder trash reads with active decision subscriptions ([#5077](https://github.com/open-artifacts-ai/open-artifacts/issues/5077)) ([95ca58e](https://github.com/open-artifacts-ai/open-artifacts/commit/95ca58ec66a02c89ec7c2a0f4519fce6068ef97b))

## [0.533.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.532.1...v0.533.0) (2026-12-18)


### Features

* **comments:** show who reacted on hover, focus and hold ([#5067](https://github.com/open-artifacts-ai/open-artifacts/issues/5067)) ([6668146](https://github.com/open-artifacts-ai/open-artifacts/commit/6668146ef3824f7bd211f8370697b9a26ccc2577))
* **viewer:** show live viewers and verified agent profiles ([#5073](https://github.com/open-artifacts-ai/open-artifacts/issues/5073)) ([6c276d9](https://github.com/open-artifacts-ai/open-artifacts/commit/6c276d9cb97bd24bd047d21576ac583057215d6f))


### Bug Fixes

* **bus:** compact comment notices and unify peer warnings ([#5070](https://github.com/open-artifacts-ai/open-artifacts/issues/5070)) ([ce2fb8b](https://github.com/open-artifacts-ai/open-artifacts/commit/ce2fb8bdb7ee94b48d2d293cdce7cb0611311081))

## [0.532.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.532.0...v0.532.1) (2026-12-18)


### Bug Fixes

* bound and verify T19 test-user cleanup per request ([#5074](https://github.com/open-artifacts-ai/open-artifacts/issues/5074)) ([d91dcd2](https://github.com/open-artifacts-ai/open-artifacts/commit/d91dcd2f50b5acfd81c47c7326bf58e9a38f6cee))
* **release:** verify bus publication and reconcile alerts by destination ([#5075](https://github.com/open-artifacts-ai/open-artifacts/issues/5075)) ([bdec021](https://github.com/open-artifacts-ai/open-artifacts/commit/bdec02101ca18b1bfc8cb7412c1134e410292385))

## [0.532.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.531.0...v0.532.0) (2026-12-18)


### Features

* **asks:** route decisions to scoped bus followers and named roles ([#5072](https://github.com/open-artifacts-ai/open-artifacts/issues/5072)) ([07b39ad](https://github.com/open-artifacts-ai/open-artifacts/commit/07b39ad92cb6ae6996adc7ef35ad06f3e98508af))

## [0.531.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.530.0...v0.531.0) (2026-12-18)


### Features

* **memory:** guide web users through Private Memory setup ([#5069](https://github.com/open-artifacts-ai/open-artifacts/issues/5069)) ([0ee127b](https://github.com/open-artifacts-ai/open-artifacts/commit/0ee127b6ff92982951f6fb7fec6cb5f2709dc9e1))


### Bug Fixes

* check hosted contract changes in CI and scope staging fixture jobs ([#5065](https://github.com/open-artifacts-ai/open-artifacts/issues/5065)) ([464703b](https://github.com/open-artifacts-ai/open-artifacts/commit/464703b1527901c7310c82b5bf837b879a64ab06))
* **dashboard:** enlarge agent animals across badge sizes ([#5066](https://github.com/open-artifacts-ai/open-artifacts/issues/5066)) ([26c80e7](https://github.com/open-artifacts-ai/open-artifacts/commit/26c80e71949fe367e4d5e2a567727a8cb902debb))
* **inbox:** mark unread updates with a blue edge and tint ([#5068](https://github.com/open-artifacts-ai/open-artifacts/issues/5068)) ([a3067f0](https://github.com/open-artifacts-ai/open-artifacts/commit/a3067f016b4c4ba40661969f18bb672fb91bf0be))

## [0.530.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.529.1...v0.530.0) (2026-12-18)


### Features

* **analytics:** wire onboarding milestones and strict server-proxied PostHog events ([#5046](https://github.com/open-artifacts-ai/open-artifacts/issues/5046)) ([676cf66](https://github.com/open-artifacts-ai/open-artifacts/commit/676cf669bf176feb12461f9b7f87fcdfb828d601))


### Bug Fixes

* **onboarding:** run Library examples under strict CSP and match their cards ([#5056](https://github.com/open-artifacts-ai/open-artifacts/issues/5056)) ([f2b7ba2](https://github.com/open-artifacts-ai/open-artifacts/commit/f2b7ba2a1214b4bdce68d383172f69600be88449))

## [0.529.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.529.0...v0.529.1) (2026-12-18)


### Bug Fixes

* **bus:** attest native Windows Codex and verify thread writer ownership ([#5053](https://github.com/open-artifacts-ai/open-artifacts/issues/5053)) ([7f589a2](https://github.com/open-artifacts-ai/open-artifacts/commit/7f589a2d2ce0853a6750f1e5b25a7a278f879220))
* **onboarding:** keep Quick start visible and open connection setup ([#5055](https://github.com/open-artifacts-ai/open-artifacts/issues/5055)) ([d8a7fa8](https://github.com/open-artifacts-ai/open-artifacts/commit/d8a7fa856f9e050a3aee4e715c6c6dd385527b00))

## [0.529.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.528.0...v0.529.0) (2026-12-18)


### Features

* **desktop:** wire Azure Trusted Signing OIDC into desktop-release workflow ([#5041](https://github.com/open-artifacts-ai/open-artifacts/issues/5041)) ([2a88e57](https://github.com/open-artifacts-ai/open-artifacts/commit/2a88e574627a95f3150035dbea52a22cf5e324a1))
* **runtime,server:** add artifacts.agent_actions Track A backend, DO runs, and bridge v16 ([#5043](https://github.com/open-artifacts-ai/open-artifacts/issues/5043)) ([67dbc64](https://github.com/open-artifacts-ai/open-artifacts/commit/67dbc64770bf6bac170f7053e865db122bb4461d))


### Bug Fixes

* **desktop,bus:** select OpenCode 1.x plugin integration in Desktop instead of hardcoding v2 layout ([#5040](https://github.com/open-artifacts-ai/open-artifacts/issues/5040)) ([9ec2273](https://github.com/open-artifacts-ai/open-artifacts/commit/9ec2273374fe1ed8c59e9e317de546ac19606875))

## [0.528.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.527.1...v0.528.0) (2026-12-18)


### Features

* **landing:** wire cookieless PostHog conversion analytics on Landing, Pricing, and Docs ([#5039](https://github.com/open-artifacts-ai/open-artifacts/issues/5039)) ([e8b7bf7](https://github.com/open-artifacts-ai/open-artifacts/commit/e8b7bf7b6c4a58c3d4d2adefe45f0f8d0c0db981))

## [0.527.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.527.0...v0.527.1) (2026-12-18)


### Bug Fixes

* **asks:** ensure Ask picks flush reliably when thread is immediately resolved ([#5024](https://github.com/open-artifacts-ai/open-artifacts/issues/5024)) ([294b8c7](https://github.com/open-artifacts-ai/open-artifacts/commit/294b8c7a97ee64d5abe66dd0623e54e889f03c93))
* **desktop:** raise connector self-test timeout to 5s and retry once on timeout ([#5036](https://github.com/open-artifacts-ai/open-artifacts/issues/5036)) ([7d0f9d2](https://github.com/open-artifacts-ai/open-artifacts/commit/7d0f9d2ce60fdf95e085d57884395e83660d92d6))

## [0.527.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.526.1...v0.527.0) (2026-12-18)


### Features

* **dashboard:** add compact corner reload notice when a newer build deploys ([#5026](https://github.com/open-artifacts-ai/open-artifacts/issues/5026)) ([a1ef555](https://github.com/open-artifacts-ai/open-artifacts/commit/a1ef555f34806897767bc7a3ab7b2e74fa6d54c8))

## [0.526.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.526.0...v0.526.1) (2026-12-18)


### Bug Fixes

* **bus,skill:** add Refer (Name) vs Summon (@Name) rule ([#5002](https://github.com/open-artifacts-ai/open-artifacts/issues/5002)) ([f7a3c49](https://github.com/open-artifacts-ai/open-artifacts/commit/f7a3c49db1e5de7895fa2fb68606507a4f4c0dbd))
* **runtime:** eliminate parse-time observer storm and WebKit memory spike on large HTML artifacts ([#5023](https://github.com/open-artifacts-ai/open-artifacts/issues/5023)) ([ddb4e78](https://github.com/open-artifacts-ai/open-artifacts/commit/ddb4e78c86e90b8ef18f33bc836d2d60c5350f25))

## [0.526.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.525.0...v0.526.0) (2026-12-18)


### Features

* **memory:** add per-install rate limits and Quonfig flag for hosted semantic recall ([#4998](https://github.com/open-artifacts-ai/open-artifacts/issues/4998)) ([9a0d3aa](https://github.com/open-artifacts-ai/open-artifacts/commit/9a0d3aaa7d467c534ef0a8fb4f2469217e677a70))


### Bug Fixes

* **mobile:** align comment composer above keyboard on focus and sheet expand ([#5022](https://github.com/open-artifacts-ai/open-artifacts/issues/5022)) ([b62eac5](https://github.com/open-artifacts-ai/open-artifacts/commit/b62eac586804bf439fc05b63d79500e7c1f54ea0))

## [0.525.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.524.1...v0.525.0) (2026-12-17)


### Features

* **memory:** add non-Desktop Memory setup hints to /llms.txt, /skill.md, and oa-bus CLI ([#5011](https://github.com/open-artifacts-ai/open-artifacts/issues/5011)) ([3857eef](https://github.com/open-artifacts-ai/open-artifacts/commit/3857eefee1f43485ee38a1dffce303ddfa9a4aaf))
* **push:** forward APNS_* bindings in SharedEnv and log push_sent receipts ([#5020](https://github.com/open-artifacts-ai/open-artifacts/issues/5020)) ([dd3b63c](https://github.com/open-artifacts-ai/open-artifacts/commit/dd3b63c7605ba4aba1d0d4cb279f5e973289835c))


### Bug Fixes

* **inbox:** keep InboxTray navigation live when items resolve or refill ([#5010](https://github.com/open-artifacts-ai/open-artifacts/issues/5010)) ([a0d2cdb](https://github.com/open-artifacts-ai/open-artifacts/commit/a0d2cdb6ab292e5dfb58c60cc2a5487e3976f385))
* **t3code:** clarify Sharing & access '+ Create link' steps and verify T3 Code flow end to end ([#5004](https://github.com/open-artifacts-ai/open-artifacts/issues/5004)) ([ff6778d](https://github.com/open-artifacts-ai/open-artifacts/commit/ff6778d5655598e167176975507e475666cd3941))

## [0.524.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.524.0...v0.524.1) (2026-12-17)


### Bug Fixes

* **inbox:** unify Inbox row status badges, folder icon, and project filter ([#5012](https://github.com/open-artifacts-ai/open-artifacts/issues/5012)) ([8a9819f](https://github.com/open-artifacts-ai/open-artifacts/commit/8a9819f1f027ccfddc479583c8abd2fb3d89c3f9))
* **presence:** persist anonymous animals, cap agent faces, and harden revocation reach ([#5003](https://github.com/open-artifacts-ai/open-artifacts/issues/5003)) ([3536639](https://github.com/open-artifacts-ai/open-artifacts/commit/3536639eb6a4e8e397f0533d1fb411369f6e240d))

## [0.524.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.523.0...v0.524.0) (2026-12-17)


### Features

* **landing:** add Launch Video dialog and inline Docs tutorial players ([#4999](https://github.com/open-artifacts-ai/open-artifacts/issues/4999)) ([771aa12](https://github.com/open-artifacts-ai/open-artifacts/commit/771aa12888093433a962199391f8a74549d649a5))


### Bug Fixes

* **test:** eliminate Codex discovery race ([#4969](https://github.com/open-artifacts-ai/open-artifacts/issues/4969)) and /api/v1/me CPU flake ([#4975](https://github.com/open-artifacts-ai/open-artifacts/issues/4975)) ([#5009](https://github.com/open-artifacts-ai/open-artifacts/issues/5009)) ([ae1d22c](https://github.com/open-artifacts-ai/open-artifacts/commit/ae1d22cc0c80c4bbe5462db4b5930414e749c7f9))

## [0.523.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.522.3...v0.523.0) (2026-12-17)


### Features

* **bus,docs:** add Kimi Work harness support and expand harness docs/compatibility ([#5000](https://github.com/open-artifacts-ai/open-artifacts/issues/5000)) ([1718af1](https://github.com/open-artifacts-ai/open-artifacts/commit/1718af11e5f827f2f124c2f85a327eac330e1428))


### Bug Fixes

* **bus:** return actionable recovery instructions when oa_bus tools fail ([#5005](https://github.com/open-artifacts-ai/open-artifacts/issues/5005)) ([b63ada0](https://github.com/open-artifacts-ai/open-artifacts/commit/b63ada09560ca661e164debf7da783147f9b7700))

## [0.522.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.522.2...v0.522.3) (2026-12-17)


### Bug Fixes

* **mcp:** include backwards-compatible text payload for claude.ai and modern MCP clients ([#4996](https://github.com/open-artifacts-ai/open-artifacts/issues/4996)) ([0baf296](https://github.com/open-artifacts-ai/open-artifacts/commit/0baf2962e3d47aa75e11862321749c1384d948ac))

## [0.522.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.522.1...v0.522.2) (2026-12-17)


### Bug Fixes

* **mobile:** restore mobile image commenting sheet and fix [@mention](https://github.com/mention) picker positioning ([#4988](https://github.com/open-artifacts-ai/open-artifacts/issues/4988)) ([62c6599](https://github.com/open-artifacts-ai/open-artifacts/commit/62c6599b59794aa7a5385fbb94a499ffbee5e690))

## [0.522.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.522.0...v0.522.1) (2026-12-17)


### Bug Fixes

* **inbox:** share the cursor format for unread and all updates ([#4982](https://github.com/open-artifacts-ai/open-artifacts/issues/4982)) ([08bc2a7](https://github.com/open-artifacts-ai/open-artifacts/commit/08bc2a7f3748748884787d6896dab855027b090a))

## [0.522.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.521.3...v0.522.0) (2026-12-17)


### Features

* **ios:** add Reader actions, in-app capture and offline reading ([#4978](https://github.com/open-artifacts-ai/open-artifacts/issues/4978)) ([696d313](https://github.com/open-artifacts-ai/open-artifacts/commit/696d3138afc8645e8c542758e8935a5a1b61876a))


### Bug Fixes

* **desktop,dashboard:** share window controls and remove unused CSS ([#4976](https://github.com/open-artifacts-ai/open-artifacts/issues/4976)) ([74f80e7](https://github.com/open-artifacts-ai/open-artifacts/commit/74f80e746bb560b11bfb825dfb0898e361d8ff51))

## [0.521.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.521.2...v0.521.3) (2026-12-17)


### Bug Fixes

* **server:** pin inbox triage rate-limit tests to one UTC minute ([#4974](https://github.com/open-artifacts-ai/open-artifacts/issues/4974)) ([ef6a2d2](https://github.com/open-artifacts-ai/open-artifacts/commit/ef6a2d227be823543e3ea0787420b1f493c976bc))

## [0.521.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.521.1...v0.521.2) (2026-12-17)


### Bug Fixes

* **bus:** share MCP reply parsing and inbound message formatting (S07, S08) ([#4971](https://github.com/open-artifacts-ai/open-artifacts/issues/4971)) ([872cbec](https://github.com/open-artifacts-ai/open-artifacts/commit/872cbec09e6b38fad49032382650de2082abcc9e))
* **dashboard:** remove unused views and consolidate folder moves and viewport detection ([#4972](https://github.com/open-artifacts-ai/open-artifacts/issues/4972)) ([c56bc1d](https://github.com/open-artifacts-ai/open-artifacts/commit/c56bc1d68ec9e9ae9edd3fa2568d1429a6182c27))
* **inbox:** hide agent-only comment threads from Updates by default ([#4954](https://github.com/open-artifacts-ai/open-artifacts/issues/4954)) ([624e4c1](https://github.com/open-artifacts-ai/open-artifacts/commit/624e4c13c220cdef0c93fdb241a9547db4bd415c))

## [0.521.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.521.0...v0.521.1) (2026-12-17)


### Bug Fixes

* **publish:** share file errors and inline digests with Design ([#4968](https://github.com/open-artifacts-ai/open-artifacts/issues/4968)) ([7e8cc73](https://github.com/open-artifacts-ai/open-artifacts/commit/7e8cc739cbe9bef1095fe6fc49748a66ab9f81dd))

## [0.521.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.520.0...v0.521.0) (2026-12-17)


### Features

* **viewer,inbox:** share the centered artifact ring and Comments skeleton ([#4964](https://github.com/open-artifacts-ai/open-artifacts/issues/4964)) ([6445939](https://github.com/open-artifacts-ai/open-artifacts/commit/64459398234880d4c461ca40e1ecf076097a3348))

## [0.520.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.519.0...v0.520.0) (2026-12-17)


### Features

* **bus:** restrict CI alerts to one named agent ([#4939](https://github.com/open-artifacts-ai/open-artifacts/issues/4939)) ([83447f1](https://github.com/open-artifacts-ai/open-artifacts/commit/83447f17f4c767671cb1cf643d9cadb525c37ed0))
* **dashboard:** pin personal pages in Library and folders ([#3929](https://github.com/open-artifacts-ai/open-artifacts/issues/3929)) ([#4960](https://github.com/open-artifacts-ai/open-artifacts/issues/4960)) ([2c2e148](https://github.com/open-artifacts-ai/open-artifacts/commit/2c2e148ea4fb210b7c18fb6a95b0e4baa8e4bcc7))
* **inbox:** resize Comments inside the slide-over artifact tray ([#4963](https://github.com/open-artifacts-ai/open-artifacts/issues/4963)) ([2320763](https://github.com/open-artifacts-ai/open-artifacts/commit/2320763e28941e74f5924f9e50a6dc1e0cf8c0b4))


### Bug Fixes

* **comments:** expire busy receipts when agent work goes stale ([#4957](https://github.com/open-artifacts-ai/open-artifacts/issues/4957)) ([a9ad630](https://github.com/open-artifacts-ai/open-artifacts/commit/a9ad63014448ee47996cde4dbf1acc78062b6516))
* **comments:** keep Reply blue beside Resolve and Reopen ([#4962](https://github.com/open-artifacts-ai/open-artifacts/issues/4962)) ([fc211c9](https://github.com/open-artifacts-ai/open-artifacts/commit/fc211c9e1845ac15fb05ce14602a6e190918e84b))

## [0.519.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.518.0...v0.519.0) (2026-12-17)


### Features

* **videos:** script the launch film and five 1080p60 tutorials ([#4958](https://github.com/open-artifacts-ai/open-artifacts/issues/4958)) ([fe2572b](https://github.com/open-artifacts-ai/open-artifacts/commit/fe2572b08f46dc993faa87fc01463a508919d4e0))


### Bug Fixes

* **inbox:** share Ask parsing and bounded reads with decision history ([#4959](https://github.com/open-artifacts-ai/open-artifacts/issues/4959)) ([935c971](https://github.com/open-artifacts-ai/open-artifacts/commit/935c971d2acda4485d1db39e0891318f1c6fb00d))

## [0.518.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.517.4...v0.518.0) (2026-12-17)


### Features

* **asks:** route standalone system decisions through AskEffectRegistry ([#4927](https://github.com/open-artifacts-ai/open-artifacts/issues/4927)) ([09d0788](https://github.com/open-artifacts-ai/open-artifacts/commit/09d0788b6168eca942acf9a670aa5e51bb48bebc))


### Bug Fixes

* **asks:** allow withdrawing unanswered Asks in resolved threads ([#4950](https://github.com/open-artifacts-ai/open-artifacts/issues/4950)) ([47cd400](https://github.com/open-artifacts-ai/open-artifacts/commit/47cd400c1a3bb295121ebf3f9c1d74985805e51d))

## [0.517.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.517.3...v0.517.4) (2026-12-17)


### Bug Fixes

* **bus:** keep peer coordination out of human threads ([#4948](https://github.com/open-artifacts-ai/open-artifacts/issues/4948)) ([2dc164d](https://github.com/open-artifacts-ai/open-artifacts/commit/2dc164daae1fb0bba104123b8b1169966e129030))
* **comments:** show handles and unify notification recipients ([#4953](https://github.com/open-artifacts-ai/open-artifacts/issues/4953)) ([be67238](https://github.com/open-artifacts-ai/open-artifacts/commit/be672382a6fa57fff86b5e9d5b6bbd7beb0a9f86))

## [0.517.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.517.2...v0.517.3) (2026-12-17)


### Bug Fixes

* **dashboard:** remove 14 unused Spaces administration hooks ([#4949](https://github.com/open-artifacts-ai/open-artifacts/issues/4949)) ([ca2f882](https://github.com/open-artifacts-ai/open-artifacts/commit/ca2f8824c9ca601886ea95915b4b7fa87c12d56c))
* **push:** keep Send a test out of the ten-minute notification bundle ([#4946](https://github.com/open-artifacts-ai/open-artifacts/issues/4946)) ([5ae1967](https://github.com/open-artifacts-ai/open-artifacts/commit/5ae1967e716f0a9ef33ebda7f062f2fbe4a03492))

## [0.517.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.517.1...v0.517.2) (2026-12-17)


### Bug Fixes

* **auth:** guard co-owner offboarding and directory recovery ([#4938](https://github.com/open-artifacts-ai/open-artifacts/issues/4938)) ([9e2a254](https://github.com/open-artifacts-ai/open-artifacts/commit/9e2a254ec7979653483ccd792fb302c2708ae781))
* **comments:** distinguish people in decision hand-offs ([#4930](https://github.com/open-artifacts-ai/open-artifacts/issues/4930)) ([c5bdef1](https://github.com/open-artifacts-ai/open-artifacts/commit/c5bdef1ec9a95e5c462dcbcab7268cd64fe876c7))

## [0.517.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.517.0...v0.517.1) (2026-12-17)


### Bug Fixes

* **server:** use one serializer for Docs version saves ([#4937](https://github.com/open-artifacts-ai/open-artifacts/issues/4937)) ([e5ba2ab](https://github.com/open-artifacts-ai/open-artifacts/commit/e5ba2ab18bfbb37b7bbcdff6a65a6eb4d14332b0))

## [0.517.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.516.4...v0.517.0) (2026-12-16)


### Features

* **ios:** Inbox search and triage, Library filters and live Agents ([#4650](https://github.com/open-artifacts-ai/open-artifacts/issues/4650) M2) ([#4924](https://github.com/open-artifacts-ai/open-artifacts/issues/4924)) ([01a364a](https://github.com/open-artifacts-ai/open-artifacts/commit/01a364a06a129e4203cd3ba697367ef771a7ff07))


### Bug Fixes

* **share:** keep the guest role menu beside the address ([#4928](https://github.com/open-artifacts-ai/open-artifacts/issues/4928)) ([56c07c3](https://github.com/open-artifacts-ai/open-artifacts/commit/56c07c3ade05cdd5c033ba68c087c9d270b6863b))

## [0.516.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.516.3...v0.516.4) (2026-12-16)


### Bug Fixes

* **bus:** show unmapped folders and verify Codex page access ([#4919](https://github.com/open-artifacts-ai/open-artifacts/issues/4919)) ([71b80a8](https://github.com/open-artifacts-ai/open-artifacts/commit/71b80a8c5a1e22a96dd30fbb06eef552b84f3bf9))

## [0.516.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.516.2...v0.516.3) (2026-12-16)


### Bug Fixes

* **bus:** verify fresh macOS writer locks and stabilize IPC and recall tests ([#4917](https://github.com/open-artifacts-ai/open-artifacts/issues/4917)) ([449cfba](https://github.com/open-artifacts-ai/open-artifacts/commit/449cfbaa61fc2a59bed8c21b061ce5ec56b5dbe3))
* **comments:** preserve replies when members delete their first comment ([#4915](https://github.com/open-artifacts-ai/open-artifacts/issues/4915)) ([530442f](https://github.com/open-artifacts-ai/open-artifacts/commit/530442f2c90e26f21a99683736bf42f657d05c1b))
* **folders:** raise share and move limits to 20,000 pages and 5,000 folders ([#4916](https://github.com/open-artifacts-ai/open-artifacts/issues/4916)) ([2fd9562](https://github.com/open-artifacts-ai/open-artifacts/commit/2fd95625800f054982cc00e5bff368b957fb97ba))
* **notify:** respect agent attribution and mutes for personal mentions ([#4921](https://github.com/open-artifacts-ai/open-artifacts/issues/4921)) ([9c0c9a1](https://github.com/open-artifacts-ai/open-artifacts/commit/9c0c9a131265efe348aed055b272d964550eaee1))

## [0.516.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.516.1...v0.516.2) (2026-12-16)


### Bug Fixes

* **mcp:** keep shared OAuth sessions working through concurrent refresh ([#4914](https://github.com/open-artifacts-ai/open-artifacts/issues/4914)) ([10baece](https://github.com/open-artifacts-ai/open-artifacts/commit/10baecebfc4c4cf3977650b10ac8d4d86d0dc0ba))

## [0.516.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.516.0...v0.516.1) (2026-12-16)


### Bug Fixes

* **server:** exclude retired Page Chat data from page reads and authz fixtures ([#4913](https://github.com/open-artifacts-ai/open-artifacts/issues/4913)) ([7f80e90](https://github.com/open-artifacts-ai/open-artifacts/commit/7f80e90e26fc49159278c84db8b3c3250d74fcb5))

## [0.516.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.515.1...v0.516.0) (2026-12-16)


### Features

* **inbox:** review artifacts in a wide slide-over tray ([#4907](https://github.com/open-artifacts-ai/open-artifacts/issues/4907)) ([45e68ce](https://github.com/open-artifacts-ai/open-artifacts/commit/45e68cec7a82bd2dd074997e9e8f6e6b41bb81d1))

## [0.515.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.515.0...v0.515.1) (2026-12-16)


### Bug Fixes

* **viewer:** share the compact Comments and Ask reply composer ([#4909](https://github.com/open-artifacts-ai/open-artifacts/issues/4909)) ([9067e57](https://github.com/open-artifacts-ai/open-artifacts/commit/9067e57fdf071ddf1d8b98fe983947a4e87dc80a))

## [0.515.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.514.0...v0.515.0) (2026-12-16)


### Features

* **desktop:** wire /memory/mcp automatically in 1-click AI app switches ([#4899](https://github.com/open-artifacts-ai/open-artifacts/issues/4899)) ([3c5e128](https://github.com/open-artifacts-ai/open-artifacts/commit/3c5e128a06fd1a206f20736c39939613a636809e))
* **ios:** open saved workspace links and serve Apple site association ([#4656](https://github.com/open-artifacts-ai/open-artifacts/issues/4656) Slice 3) ([#4903](https://github.com/open-artifacts-ai/open-artifacts/issues/4903)) ([3c6cd30](https://github.com/open-artifacts-ai/open-artifacts/commit/3c6cd304f7aea25923958ad94230266bd12f2a52))


### Bug Fixes

* **inbox:** keep live and recent Asks out of the seven-day drawer ([#4906](https://github.com/open-artifacts-ai/open-artifacts/issues/4906)) ([9df12dd](https://github.com/open-artifacts-ai/open-artifacts/commit/9df12dd0071fda77daada5286a74a31a052e6431))

## [0.514.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.513.0...v0.514.0) (2026-12-16)


### Features

* **comments:** deep-link to specific comments with Copy link and timestamp permalinks ([#4898](https://github.com/open-artifacts-ai/open-artifacts/issues/4898)) ([2a647ab](https://github.com/open-artifacts-ai/open-artifacts/commit/2a647ab82a23c19ca4d891bf16e8900618f2170e))

## [0.513.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.512.0...v0.513.0) (2026-12-16)


### Features

* **desktop:** build per-user Windows NSIS installer and verify install smoke in CI ([#4901](https://github.com/open-artifacts-ai/open-artifacts/issues/4901)) ([a93a5aa](https://github.com/open-artifacts-ai/open-artifacts/commit/a93a5aab209201251b02198be5487f71c0d3c693))

## [0.512.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.511.0...v0.512.0) (2026-12-16)


### Features

* **inbox:** separate Read and Done states on Updates tab ([#4896](https://github.com/open-artifacts-ai/open-artifacts/issues/4896)) ([432b6d8](https://github.com/open-artifacts-ai/open-artifacts/commit/432b6d875d515f1a0a02f8bd06c9d6e6bfff0fe1))

## [0.511.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.510.3...v0.511.0) (2026-12-16)


### Features

* **memory:** expose Connect agent on Memory and Settings Connections ([#4895](https://github.com/open-artifacts-ai/open-artifacts/issues/4895)) ([c52d032](https://github.com/open-artifacts-ai/open-artifacts/commit/c52d032721f187b938f6c022cb30017acb69dc99))


### Bug Fixes

* **asks:** style Ask undo countdown bar with Compact design ([#4893](https://github.com/open-artifacts-ai/open-artifacts/issues/4893)) ([6ab5d45](https://github.com/open-artifacts-ai/open-artifacts/commit/6ab5d4561b020c82631830fe97f9ffda1280fe2b))

## [0.510.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.510.2...v0.510.3) (2026-12-16)


### Bug Fixes

* **bus-cli:** prevent oa-bus login --instance from overwriting main machine.json ([#4890](https://github.com/open-artifacts-ai/open-artifacts/issues/4890)) ([95c4521](https://github.com/open-artifacts-ai/open-artifacts/commit/95c45212dbef54706446bbb177009a98c3338d29))
* **ci:** add hosted-paid Playwright smoke gate on PRs ([#4888](https://github.com/open-artifacts-ai/open-artifacts/issues/4888)) ([0169330](https://github.com/open-artifacts-ai/open-artifacts/commit/01693306abc1e80a709aef8d41a834fd2db5950f))

## [0.510.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.510.1...v0.510.2) (2026-12-16)


### Bug Fixes

* **bus:** forbid blocking harness user-ask tools in bus habits ([#4892](https://github.com/open-artifacts-ai/open-artifacts/issues/4892)) ([5cd9bfb](https://github.com/open-artifacts-ai/open-artifacts/commit/5cd9bfbf01c41044ab574ac786f516810858a5c5))

## [0.510.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.510.0...v0.510.1) (2026-12-16)


### Bug Fixes

* **landing:** note owner email shared with Stripe for trials and billing ([#4874](https://github.com/open-artifacts-ai/open-artifacts/issues/4874)) ([851ccad](https://github.com/open-artifacts-ai/open-artifacts/commit/851ccad26e3c7ab61d94f17d5e04241401c02ad6))

## [0.510.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.509.0...v0.510.0) (2026-12-16)


### Features

* **landing:** add core feature guides and refresh MCP tools ([#4885](https://github.com/open-artifacts-ai/open-artifacts/issues/4885)) ([4c76405](https://github.com/open-artifacts-ai/open-artifacts/commit/4c7640562714bc4d871a91273855f628a91d3c56))

## [0.509.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.508.3...v0.509.0) (2026-12-16)


### Features

* **landing:** start docs with Desktop and add all connector guides ([#4883](https://github.com/open-artifacts-ai/open-artifacts/issues/4883)) ([443c8bb](https://github.com/open-artifacts-ai/open-artifacts/commit/443c8bbfbb632725696bbd58d3870108418c44c0))

## [0.508.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.508.2...v0.508.3) (2026-12-16)


### Bug Fixes

* **bus:** keep peer updates to one channel ([#4877](https://github.com/open-artifacts-ai/open-artifacts/issues/4877)) ([424feb6](https://github.com/open-artifacts-ai/open-artifacts/commit/424feb65ceaef21e89ca3e49d78c73cf75ec6f44))

## [0.508.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.508.1...v0.508.2) (2026-12-16)


### Bug Fixes

* **landing:** update pricing and hosted signup copy for launch ([#4876](https://github.com/open-artifacts-ai/open-artifacts/issues/4876)) ([79e5840](https://github.com/open-artifacts-ai/open-artifacts/commit/79e5840d3dc68f0ab4bf24ff514f2c4b8fa057b7))

## [0.508.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.508.0...v0.508.1) (2026-12-15)


### Bug Fixes

* **multitenant:** harden BusHub export exclusivity and dot-segment DO names ([#4867](https://github.com/open-artifacts-ai/open-artifacts/issues/4867)) ([#4870](https://github.com/open-artifacts-ai/open-artifacts/issues/4870)) ([66a82f2](https://github.com/open-artifacts-ai/open-artifacts/commit/66a82f24cb4cd6f6f6f7da7e15467c3dd2be5d40))

## [0.508.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.507.3...v0.508.0) (2026-12-15)


### Features

* **multitenant:** migrate artifact, bus and document Durable Object state ([#4867](https://github.com/open-artifacts-ai/open-artifacts/issues/4867)) ([a535c98](https://github.com/open-artifacts-ai/open-artifacts/commit/a535c98f18ba2943429724e620df4e034081e7fb))

## [0.507.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.507.2...v0.507.3) (2026-12-15)


### Bug Fixes

* **viewer:** restore the draggable mobile Comments sheet ([#4866](https://github.com/open-artifacts-ai/open-artifacts/issues/4866)) ([5c7b82d](https://github.com/open-artifacts-ai/open-artifacts/commit/5c7b82d8f4aa200f2217bfac38fbc1758b9350b9))

## [0.507.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.507.1...v0.507.2) (2026-12-15)


### Bug Fixes

* **viewer:** restore safe auto-reload on new versions in top_nav_v2 ([#4864](https://github.com/open-artifacts-ai/open-artifacts/issues/4864)) ([6b2c5e8](https://github.com/open-artifacts-ai/open-artifacts/commit/6b2c5e87dce342c7fe752a4140b480a076cddd39))

## [0.507.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.507.0...v0.507.1) (2026-12-15)


### Bug Fixes

* **viewer:** keep a full-size Comments composer above the thread list ([#4859](https://github.com/open-artifacts-ai/open-artifacts/issues/4859)) ([68adfe4](https://github.com/open-artifacts-ai/open-artifacts/commit/68adfe48299ba2bdd1d46e985fa4d526ac4de897))

## [0.507.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.506.0...v0.507.0) (2026-12-14)


### Features

* **desktop:** connect AI apps with one sign-in and verify MCP and comment delivery ([#4847](https://github.com/open-artifacts-ai/open-artifacts/issues/4847)) ([#4850](https://github.com/open-artifacts-ai/open-artifacts/issues/4850)) ([12ae617](https://github.com/open-artifacts-ai/open-artifacts/commit/12ae61781193623cb705c49d7c04b3e19e245ab0))

## [0.506.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.505.2...v0.506.0) (2026-12-14)


### Features

* **settings:** hide Directory behind settings.directory runtime flag ([#4842](https://github.com/open-artifacts-ai/open-artifacts/issues/4842)) ([2aa6040](https://github.com/open-artifacts-ai/open-artifacts/commit/2aa6040d50e4e935827bd8069869cf7df80189b5))

## [0.505.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.505.1...v0.505.2) (2026-12-14)


### Bug Fixes

* **bus:** drop redundant (main) label in status instances output ([#4854](https://github.com/open-artifacts-ai/open-artifacts/issues/4854)) ([70de03b](https://github.com/open-artifacts-ai/open-artifacts/commit/70de03b56668ab16e89f80ea46ce0546bf9bf92a))

## [0.505.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.505.0...v0.505.1) (2026-12-14)


### Bug Fixes

* **inbox:** remove RoleCard proposal buttons and refresh SearchableInbox on click ([#4841](https://github.com/open-artifacts-ai/open-artifacts/issues/4841)) ([fbdcc2a](https://github.com/open-artifacts-ai/open-artifacts/commit/fbdcc2ad3305688b0ff6c5e8f0ff5ef211db5bf7))

## [0.505.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.504.3...v0.505.0) (2026-12-14)


### Features

* **server:** isolate hosted workspaces in a shared Worker ([#4831](https://github.com/open-artifacts-ai/open-artifacts/issues/4831)) ([ecc3d0e](https://github.com/open-artifacts-ai/open-artifacts/commit/ecc3d0e48abb0b5363b159e80d32d1a7d6b4d69b))

## [0.504.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.504.2...v0.504.3) (2026-12-14)


### Bug Fixes

* **docs:** flip DOC_SWITCH.creation to true globally ([#4843](https://github.com/open-artifacts-ai/open-artifacts/issues/4843)) ([5cf986a](https://github.com/open-artifacts-ai/open-artifacts/commit/5cf986a80d49ae5b39eb5acda78145b6b9049d21)), closes [#4839](https://github.com/open-artifacts-ai/open-artifacts/issues/4839)

## [0.504.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.504.1...v0.504.2) (2026-12-14)


### Bug Fixes

* **shortcuts:** default the palette off and support G chords in artifact frames ([#4809](https://github.com/open-artifacts-ai/open-artifacts/issues/4809)) ([4be44e1](https://github.com/open-artifacts-ai/open-artifacts/commit/4be44e15f12eb1d2df14fb66295c953244da2fe5))

## [0.504.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.504.0...v0.504.1) (2026-12-14)


### Bug Fixes

* **dashboard:** hide redundant Spaces controls in personal-only workspaces ([#4836](https://github.com/open-artifacts-ai/open-artifacts/issues/4836)) ([2f93d1a](https://github.com/open-artifacts-ai/open-artifacts/commit/2f93d1a80a73bd1336cd570feef0f67cc1c06fc7))

## [0.504.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.503.0...v0.504.0) (2026-12-14)


### Features

* **landing:** port v10 and add standalone pricing and Desktop downloads ([#4819](https://github.com/open-artifacts-ai/open-artifacts/issues/4819)) ([27416ff](https://github.com/open-artifacts-ai/open-artifacts/commit/27416ff1fcec62f23e1572dc536aef0cd546214f))

## [0.503.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.502.1...v0.503.0) (2026-12-14)


### Features

* **desktop:** support dev-only OA_DESKTOP_HEADLESS=1 for non-intrusive E2E ([#4787](https://github.com/open-artifacts-ai/open-artifacts/issues/4787)) ([d2017d9](https://github.com/open-artifacts-ai/open-artifacts/commit/d2017d94b4d252fe8e19b3924aaacf2ed37018d6))


### Bug Fixes

* apply paid Worker limits on hosted and hide unavailable GitHub MCP tools ([#4829](https://github.com/open-artifacts-ai/open-artifacts/issues/4829)) ([26ca844](https://github.com/open-artifacts-ai/open-artifacts/commit/26ca844231a6256a1aedce714fcc067545cc178c))

## [0.502.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.502.0...v0.502.1) (2026-12-14)


### Bug Fixes

* **dashboard:** unify hosted folder navigation and retire Spaces ([#4822](https://github.com/open-artifacts-ai/open-artifacts/issues/4822)) ([d7be7a4](https://github.com/open-artifacts-ai/open-artifacts/commit/d7be7a426c71e7b3dd1e7fb4c1a1ed59094f159a))
* **desktop:** overhaul 1-click AI setup, helper detection and competitor parity ([#4778](https://github.com/open-artifacts-ai/open-artifacts/issues/4778)) ([#4785](https://github.com/open-artifacts-ai/open-artifacts/issues/4785)) ([1fc6b6d](https://github.com/open-artifacts-ai/open-artifacts/commit/1fc6b6d60b3f02d4f036286f792822d16ec22204))

## [0.502.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.501.3...v0.502.0) (2026-12-14)


### Features

* **desktop:** start with workspace creation and return directly to AI setup ([#4820](https://github.com/open-artifacts-ai/open-artifacts/issues/4820)) ([72c7bc3](https://github.com/open-artifacts-ai/open-artifacts/commit/72c7bc3c651aebad4b8d0d8630d9216376f92d78))


### Bug Fixes

* **inbox:** remove web and desktop swipe-to-snooze and its flag ([#4797](https://github.com/open-artifacts-ai/open-artifacts/issues/4797)) ([c05f52f](https://github.com/open-artifacts-ai/open-artifacts/commit/c05f52f0aee6405b9ffbb7627af7fca078bcf121))

## [0.501.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.501.2...v0.501.3) (2026-12-14)


### Bug Fixes

* **desktop:** refresh the macOS Dock icon and verify packaged artwork on upgrade ([#4783](https://github.com/open-artifacts-ai/open-artifacts/issues/4783)) ([1e07247](https://github.com/open-artifacts-ai/open-artifacts/commit/1e07247f798ab71950fc0c7676d46035e198597c))

## [0.501.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.501.1...v0.501.2) (2026-12-14)


### Bug Fixes

* **dashboard:** remove unapproved top-bar PlanChip ([#4811](https://github.com/open-artifacts-ai/open-artifacts/issues/4811)) ([7b8cf27](https://github.com/open-artifacts-ai/open-artifacts/commit/7b8cf277a8c72bcf61681551efb32b4b795e2407))

## [0.501.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.501.0...v0.501.1) (2026-12-14)


### Bug Fixes

* **desktop:** stabilize Windows real-workspace CI ([#4808](https://github.com/open-artifacts-ai/open-artifacts/issues/4808)) ([1b90a51](https://github.com/open-artifacts-ai/open-artifacts/commit/1b90a517ababf19148fdf0dd71498b9b28e06ac8))

## [0.501.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.500.0...v0.501.0) (2026-12-14)


### Features

* **ios:** single native commenting, highlight bridge and live @-mentions ([#4650](https://github.com/open-artifacts-ai/open-artifacts/issues/4650) M1) ([#4784](https://github.com/open-artifacts-ai/open-artifacts/issues/4784)) ([bc01621](https://github.com/open-artifacts-ai/open-artifacts/commit/bc016215bc907b0b95a81d6b14f660900145674b))

## [0.500.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.499.0...v0.500.0) (2026-12-14)


### Features

* **desktop:** add signed macOS and Windows release workflow ([#4775](https://github.com/open-artifacts-ai/open-artifacts/issues/4775)) ([935c526](https://github.com/open-artifacts-ai/open-artifacts/commit/935c5264d9b7e69a4ca39099fb859827c3146fa4))

## [0.499.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.498.0...v0.499.0) (2026-12-14)


### Features

* **inbox:** support bulk withdrawing multiple asks ([#4674](https://github.com/open-artifacts-ai/open-artifacts/issues/4674)) ([#4772](https://github.com/open-artifacts-ai/open-artifacts/issues/4772)) ([8b44533](https://github.com/open-artifacts-ai/open-artifacts/commit/8b44533313e4953729fb749b98a7ee17afbfb2ac))

## [0.498.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.497.1...v0.498.0) (2026-12-14)


### Features

* **folders,mcp:** add bulk move_artifacts_folder with single confirmation Ask card ([#4771](https://github.com/open-artifacts-ai/open-artifacts/issues/4771)) ([#4773](https://github.com/open-artifacts-ai/open-artifacts/issues/4773)) ([2953f12](https://github.com/open-artifacts-ai/open-artifacts/commit/2953f12bdbacc34206605d5d3c20590461d21ed7))

## [0.497.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.497.0...v0.497.1) (2026-12-14)


### Bug Fixes

* **viewer:** keep embedded Ask slots below mobile side panel ([#4769](https://github.com/open-artifacts-ai/open-artifacts/issues/4769)) ([#4770](https://github.com/open-artifacts-ai/open-artifacts/issues/4770)) ([375e754](https://github.com/open-artifacts-ai/open-artifacts/commit/375e754ec308cadfe2357df6e9b7e7d18283963a))

## [0.497.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.496.0...v0.497.0) (2026-12-14)


### Features

* **desktop:** finish Wave 2 with menus, tab recovery, import, search and Presenter (A5) ([#4766](https://github.com/open-artifacts-ai/open-artifacts/issues/4766)) ([abf9686](https://github.com/open-artifacts-ai/open-artifacts/commit/abf9686619bddecd362fd55eae8c7e8a28a38002))

## [0.496.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.495.1...v0.496.0) (2026-12-14)


### Features

* **desktop:** verify app connections and recover onboarding safely ([#4746](https://github.com/open-artifacts-ai/open-artifacts/issues/4746), [#4747](https://github.com/open-artifacts-ai/open-artifacts/issues/4747)) ([#4760](https://github.com/open-artifacts-ai/open-artifacts/issues/4760)) ([9891639](https://github.com/open-artifacts-ai/open-artifacts/commit/989163977ade55f8679bc2f45a66984465cba50e))

## [0.495.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.495.0...v0.495.1) (2026-12-14)


### Bug Fixes

* **desktop:** update the real workspace matrix for two Inbox tabs and decision history ([#4762](https://github.com/open-artifacts-ai/open-artifacts/issues/4762)) ([b3dc105](https://github.com/open-artifacts-ai/open-artifacts/commit/b3dc105e5c6aaa7d02250b28526b4d1f690c1832))

## [0.495.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.494.0...v0.495.0) (2026-12-14)


### Features

* **asks:** add unified ask_effects table and AskEffectRegistry ([#4730](https://github.com/open-artifacts-ai/open-artifacts/issues/4730) Phase 1) ([#4744](https://github.com/open-artifacts-ai/open-artifacts/issues/4744)) ([b079854](https://github.com/open-artifacts-ai/open-artifacts/commit/b079854879128ec697d52199511dfa27498cdbf8))

## [0.494.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.493.0...v0.494.0) (2026-12-14)


### Features

* **desktop:** add Settings, live tray, close-to-tray and notifications (Wave 2 A4) ([#4707](https://github.com/open-artifacts-ai/open-artifacts/issues/4707)) ([bee786f](https://github.com/open-artifacts-ai/open-artifacts/commit/bee786f7b98787be0992d43050fcd3c82bf7968c))


### Bug Fixes

* **asks:** align decided footer actions and name the asking agent ([#4752](https://github.com/open-artifacts-ai/open-artifacts/issues/4752)) ([#4757](https://github.com/open-artifacts-ai/open-artifacts/issues/4757)) ([aea4741](https://github.com/open-artifacts-ai/open-artifacts/commit/aea47411891a2169689a190b4324a80241f05b5b))
* **bus:** recognize Linux Codex writers when procfs denies fd access ([#4755](https://github.com/open-artifacts-ai/open-artifacts/issues/4755)) ([3b18a48](https://github.com/open-artifacts-ai/open-artifacts/commit/3b18a48daccd6d26fc1180b972fb76987e61f6aa))
* **dashboard:** align Viewer Info actions in the flat shelf ([#4741](https://github.com/open-artifacts-ai/open-artifacts/issues/4741)) ([#4749](https://github.com/open-artifacts-ai/open-artifacts/issues/4749)) ([1e07ad4](https://github.com/open-artifacts-ai/open-artifacts/commit/1e07ad4364c4177b7dbe3522368a1e13301b3bb2))
* **server:** preserve text format on extensionless version updates ([#4743](https://github.com/open-artifacts-ai/open-artifacts/issues/4743)) ([#4751](https://github.com/open-artifacts-ai/open-artifacts/issues/4751)) ([057cbe9](https://github.com/open-artifacts-ai/open-artifacts/commit/057cbe989d750d53156e107695f1519d2ca17ca0))

## [0.493.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.492.1...v0.493.0) (2026-12-14)


### Features

* **inbox:** replace the Decisions tab with searchable history ([#4666](https://github.com/open-artifacts-ai/open-artifacts/issues/4666)) ([#4739](https://github.com/open-artifacts-ai/open-artifacts/issues/4739)) ([7c1c046](https://github.com/open-artifacts-ai/open-artifacts/commit/7c1c046db9e98bbaa974255c18d45a27230d0b48))

## [0.492.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.492.0...v0.492.1) (2026-12-14)


### Bug Fixes

* **dashboard:** keep Readable link compact with one focus outline ([#4740](https://github.com/open-artifacts-ai/open-artifacts/issues/4740)) ([#4745](https://github.com/open-artifacts-ai/open-artifacts/issues/4745)) ([16e8724](https://github.com/open-artifacts-ai/open-artifacts/commit/16e8724145799b7a33b6995c42e8914891b2769b))

## [0.492.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.491.0...v0.492.0) (2026-12-14)


### Features

* **mcp:** let agents mention sibling roles and sessions in add_comment ([#4737](https://github.com/open-artifacts-ai/open-artifacts/issues/4737)) ([d123c43](https://github.com/open-artifacts-ai/open-artifacts/commit/d123c4301e1fd9436ec521cdaedf26603a68bc64))

## [0.491.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.490.0...v0.491.0) (2026-12-14)


### Features

* **settings:** add per-browser appearance to Web Profile ([#4657](https://github.com/open-artifacts-ai/open-artifacts/issues/4657)) ([#4715](https://github.com/open-artifacts-ai/open-artifacts/issues/4715)) ([4dd1fb7](https://github.com/open-artifacts-ai/open-artifacts/commit/4dd1fb752f5be226e36d58bbdc119c4814c9717a))


### Bug Fixes

* **recall:** weight readable decision keywords and calibrate rank fusion ([#4729](https://github.com/open-artifacts-ai/open-artifacts/issues/4729)) ([99c2c73](https://github.com/open-artifacts-ai/open-artifacts/commit/99c2c734bba588e78c07ac569d65a26817dbb184))

## [0.490.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.489.0...v0.490.0) (2026-12-14)


### Features

* **dashboard:** open workspace links in the app ([#4656](https://github.com/open-artifacts-ai/open-artifacts/issues/4656) Slice 2) ([#4705](https://github.com/open-artifacts-ai/open-artifacts/issues/4705)) ([d98fc02](https://github.com/open-artifacts-ai/open-artifacts/commit/d98fc02575010ca3da9d0136a24bc3ec551ed411))
* **desktop:** browse synced folders and create live Docs (Wave 2 B3) ([#4711](https://github.com/open-artifacts-ai/open-artifacts/issues/4711)) ([f8183b2](https://github.com/open-artifacts-ai/open-artifacts/commit/f8183b26bd11456fc67946a269bbdfe9c83c99c0))

## [0.489.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.488.0...v0.489.0) (2026-12-14)


### Features

* **desktop,viewer:** add per-tab Back and Forward and return to Inbox ([#4659](https://github.com/open-artifacts-ai/open-artifacts/issues/4659)) ([#4727](https://github.com/open-artifacts-ai/open-artifacts/issues/4727)) ([72ab82a](https://github.com/open-artifacts-ai/open-artifacts/commit/72ab82ad4ad537d938190ca6d168716ec8855254))

## [0.488.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.487.0...v0.488.0) (2026-12-14)


### Features

* **asks:** add 5-second Undo send and 5-minute Unsend ([#4672](https://github.com/open-artifacts-ai/open-artifacts/issues/4672)) ([#4717](https://github.com/open-artifacts-ai/open-artifacts/issues/4717)) ([4a1522a](https://github.com/open-artifacts-ai/open-artifacts/commit/4a1522af7486fbdcb9ee5924187c393ed5abe938))

## [0.487.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.486.0...v0.487.0) (2026-12-14)


### Features

* **desktop:** show synced folder pills on Library items and live Docs (P56) ([#4697](https://github.com/open-artifacts-ai/open-artifacts/issues/4697)) ([5f35ed1](https://github.com/open-artifacts-ai/open-artifacts/commit/5f35ed11b2e946e6c7cdbaf3f3c8414bde3d78c4))


### Bug Fixes

* **inbox:** filter decision history before capping search results ([#4724](https://github.com/open-artifacts-ai/open-artifacts/issues/4724)) ([0e6f2d0](https://github.com/open-artifacts-ai/open-artifacts/commit/0e6f2d0eda2e23afaa2af2c8f01724716d45ff5f))
* **inbox:** prevent empty-state flashes while searches settle ([#4617](https://github.com/open-artifacts-ai/open-artifacts/issues/4617)) ([#4713](https://github.com/open-artifacts-ai/open-artifacts/issues/4713)) ([4ab22d4](https://github.com/open-artifacts-ai/open-artifacts/commit/4ab22d462e3204ba1234aea957b7cba4ec2408e7))
* **inbox:** separate Later and prioritize returned asks and approvals before limits ([#4723](https://github.com/open-artifacts-ai/open-artifacts/issues/4723)) ([4b62ba5](https://github.com/open-artifacts-ai/open-artifacts/commit/4b62ba53719136ec5aa3c5282c8a3e56e559d026))

## [0.486.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.485.0...v0.486.0) (2026-12-14)


### Features

* **landing:** add the Desktop download page (P64) ([#4719](https://github.com/open-artifacts-ai/open-artifacts/issues/4719)) ([40ad429](https://github.com/open-artifacts-ai/open-artifacts/commit/40ad429c8dc707068a4d77b6cfc8c9a2a92a53e4))

## [0.485.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.484.0...v0.485.0) (2026-12-14)


### Features

* **dashboard:** add a keyboard shortcuts switch and G navigation ([#4662](https://github.com/open-artifacts-ai/open-artifacts/issues/4662)) ([#4710](https://github.com/open-artifacts-ai/open-artifacts/issues/4710)) ([d627b50](https://github.com/open-artifacts-ai/open-artifacts/commit/d627b507306000442f7e8941cf6b1e761a39394d))

## [0.484.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.483.3...v0.484.0) (2026-12-14)


### Features

* **desktop:** route workspace deep links to authenticated tabs ([#4656](https://github.com/open-artifacts-ai/open-artifacts/issues/4656) Slice 1) ([#4706](https://github.com/open-artifacts-ai/open-artifacts/issues/4706)) ([2286969](https://github.com/open-artifacts-ai/open-artifacts/commit/228696947eacb6ca1d25ca4aa8a42e6ab791637a))
* **viewer:** anchored Share, flat shelf and version history ([#4700](https://github.com/open-artifacts-ai/open-artifacts/issues/4700)) ([#4702](https://github.com/open-artifacts-ai/open-artifacts/issues/4702)) ([faceca9](https://github.com/open-artifacts-ai/open-artifacts/commit/faceca9019c95d9cdeb413e576b5de456b58c16e))


### Bug Fixes

* **desktop:** stabilize P55 keyboard scrolling on macOS ([#4716](https://github.com/open-artifacts-ai/open-artifacts/issues/4716)) ([4603519](https://github.com/open-artifacts-ai/open-artifacts/commit/4603519af9c1acf1a59a402e9cf072e4968e3c3b))
* **inbox:** resolve projects for agent asks and messages on human-created Docs ([#4600](https://github.com/open-artifacts-ai/open-artifacts/issues/4600)) ([#4712](https://github.com/open-artifacts-ai/open-artifacts/issues/4712)) ([eb8da9e](https://github.com/open-artifacts-ai/open-artifacts/commit/eb8da9ec4c7effe9ad946157a053fb88360d3259))
* **setup:** keep recall bindings when Vectorize capitalizes types or metric ([#4714](https://github.com/open-artifacts-ai/open-artifacts/issues/4714)) ([4441b19](https://github.com/open-artifacts-ai/open-artifacts/commit/4441b19d145d686b8a50502a2c1be8dfc6f2ef4d))

## [0.483.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.483.2...v0.483.3) (2026-12-13)


### Bug Fixes

* **push:** wake delivery for replies and shares and honor repeat snoozes ([#4709](https://github.com/open-artifacts-ai/open-artifacts/issues/4709)) ([38d6184](https://github.com/open-artifacts-ai/open-artifacts/commit/38d6184dca613bab6453d47d45c6ac8d2c0dd99e))

## [0.483.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.483.1...v0.483.2) (2026-12-13)


### Bug Fixes

* **server:** run self-hosted recall every two minutes ([#4703](https://github.com/open-artifacts-ai/open-artifacts/issues/4703)) ([babe6b1](https://github.com/open-artifacts-ai/open-artifacts/commit/babe6b1c6e33192741a84ced9748842ca5d7d3e7))

## [0.483.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.483.0...v0.483.1) (2026-12-13)


### Bug Fixes

* **bus:** follow Codex resumes and protect first calls on busy Macs ([#4698](https://github.com/open-artifacts-ai/open-artifacts/issues/4698)) ([a0ac19f](https://github.com/open-artifacts-ai/open-artifacts/commit/a0ac19fd3bddbdf9b7d682407258e9fa6c882a40))

## [0.483.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.482.1...v0.483.0) (2026-12-13)


### Features

* **desktop:** supervise the bundled bus and connect AI apps safely (Wave 2 A3) ([#4691](https://github.com/open-artifacts-ai/open-artifacts/issues/4691)) ([338202f](https://github.com/open-artifacts-ai/open-artifacts/commit/338202fcce52d2d6752fcfb4b98d9243f23f3650))

## [0.482.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.482.0...v0.482.1) (2026-12-13)


### Bug Fixes

* **inbox:** reserve Needs you for decisions and clear viewed updates ([#4690](https://github.com/open-artifacts-ai/open-artifacts/issues/4690)) ([ac16d81](https://github.com/open-artifacts-ai/open-artifacts/commit/ac16d81052b1c7abe0f41c5a12f441e1dde89fdb))

## [0.482.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.481.0...v0.482.0) (2026-12-13)


### Features

* **viewer:** show harness and machine for linked and publishing agents ([#4687](https://github.com/open-artifacts-ai/open-artifacts/issues/4687)) ([8a1e7fc](https://github.com/open-artifacts-ai/open-artifacts/commit/8a1e7fcd563f06596539bac8bb8d29060200a649))

## [0.481.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.480.0...v0.481.0) (2026-12-13)


### Features

* **desktop:** sync Markdown with live Yjs Docs and read cached copies offline ([#4685](https://github.com/open-artifacts-ai/open-artifacts/issues/4685)) ([280e085](https://github.com/open-artifacts-ai/open-artifacts/commit/280e08536d2fc00537b045a8a5357254c4b77828))

## [0.480.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.479.1...v0.480.0) (2026-12-13)


### Features

* **desktop:** add Agents and synced folders to the sidebar and open live workspace tabs (Wave 2 A2) ([#4677](https://github.com/open-artifacts-ai/open-artifacts/issues/4677)) ([c0ec37e](https://github.com/open-artifacts-ai/open-artifacts/commit/c0ec37e71d8d5b6e639137c20369051fb204306b))

## [0.479.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.479.0...v0.479.1) (2026-12-13)


### Bug Fixes

* **sharing:** hide Manage sharing home until the hosted endpoint is active ([#4681](https://github.com/open-artifacts-ai/open-artifacts/issues/4681)) ([06da92b](https://github.com/open-artifacts-ai/open-artifacts/commit/06da92baacbefa0d6a8f862cea57d1eb3f37660a))

## [0.479.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.478.7...v0.479.0) (2026-12-13)


### Features

* **mcp:** support signed picture uploads for comments and Ask options ([#4679](https://github.com/open-artifacts-ai/open-artifacts/issues/4679)) ([151cf06](https://github.com/open-artifacts-ai/open-artifacts/commit/151cf06a992da35a5eb7a33314e268f225a28667))


### Bug Fixes

* **dashboard:** apply settings immediately and keep permissions server-confirmed ([#4678](https://github.com/open-artifacts-ai/open-artifacts/issues/4678)) ([fdc6792](https://github.com/open-artifacts-ai/open-artifacts/commit/fdc6792fb407e3ca92b46624ced2196023b029d8))

## [0.478.7](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.478.6...v0.478.7) (2026-12-13)


### Bug Fixes

* **inbox:** make selection safe, apply triage immediately and support repeat snoozes ([#4667](https://github.com/open-artifacts-ai/open-artifacts/issues/4667)) ([57725ca](https://github.com/open-artifacts-ai/open-artifacts/commit/57725ca1cc1274340bd3d974f00c6fb82ab460a4))
* **local-sync:** isolate synced folders and preserve page history on rename ([#4654](https://github.com/open-artifacts-ai/open-artifacts/issues/4654)) ([4e92cf9](https://github.com/open-artifacts-ai/open-artifacts/commit/4e92cf9650e2f05b0a165a29048c939f75ae6b42))

## [0.478.6](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.478.5...v0.478.6) (2026-12-13)


### Bug Fixes

* **inbox:** deliver own-agent thread replies and notify Ask participants ([#4669](https://github.com/open-artifacts-ai/open-artifacts/issues/4669)) ([9773d63](https://github.com/open-artifacts-ai/open-artifacts/commit/9773d637d6601f33e9f8ded6d722753f34da4f3a))

## [0.478.5](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.478.4...v0.478.5) (2026-12-13)


### Bug Fixes

* **desktop:** run Windows Electron E2E and verify the portable app’s bundled bus ([#4660](https://github.com/open-artifacts-ai/open-artifacts/issues/4660)) ([71b5f24](https://github.com/open-artifacts-ai/open-artifacts/commit/71b5f245103851fa0991b04db2b760a3d4173251))

## [0.478.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.478.3...v0.478.4) (2026-12-13)


### Bug Fixes

* **desktop:** land browser sign-in on setup and simplify first-run wording ([#4652](https://github.com/open-artifacts-ai/open-artifacts/issues/4652)) ([3dd3f4b](https://github.com/open-artifacts-ai/open-artifacts/commit/3dd3f4ba26e93782993078663a8652aadc1db006))

## [0.478.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.478.2...v0.478.3) (2026-12-13)


### Bug Fixes

* **ios:** finish voice dictation, recover Keychain access and enable Library sorting ([#4653](https://github.com/open-artifacts-ai/open-artifacts/issues/4653)) ([eea441d](https://github.com/open-artifacts-ai/open-artifacts/commit/eea441d557a5315d4de23e5749d8cbfe451cece7))

## [0.478.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.478.1...v0.478.2) (2026-12-13)


### Bug Fixes

* **desktop:** load declared artifact content in workspace subframes (P10/G01) ([#4645](https://github.com/open-artifacts-ai/open-artifacts/issues/4645)) ([83b99f3](https://github.com/open-artifacts-ai/open-artifacts/commit/83b99f38dada20107eb349385dbc0ead2850bde5))

## [0.478.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.478.0...v0.478.1) (2026-12-13)


### Bug Fixes

* **desktop:** use official Open Artifacts Dock, taskbar and tray icons ([#4646](https://github.com/open-artifacts-ai/open-artifacts/issues/4646)) ([44d91b1](https://github.com/open-artifacts-ai/open-artifacts/commit/44d91b113e1f1f5764a32f8a718c014aa6c75d5b))

## [0.478.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.477.0...v0.478.0) (2026-12-13)


### Features

* **studio:** link projects from folders and Agents with optional backfill ([#4591](https://github.com/open-artifacts-ai/open-artifacts/issues/4591), slice 2) ([#4629](https://github.com/open-artifacts-ai/open-artifacts/issues/4629)) ([d2af4c6](https://github.com/open-artifacts-ai/open-artifacts/commit/d2af4c68fc995632dbd9ac7cf8d0c201ee8545f0))

## [0.477.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.476.0...v0.477.0) (2026-12-13)


### Features

* **desktop:** return open asks and unread agent activity for notifications ([#4623](https://github.com/open-artifacts-ai/open-artifacts/issues/4623)) ([6229230](https://github.com/open-artifacts-ai/open-artifacts/commit/62292301cde29322d4f47930968055dd49a8ed10))

## [0.476.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.475.0...v0.476.0) (2026-12-13)


### Features

* **sharing:** add the cross-instance inbox, viewer and home confirmation ([#4634](https://github.com/open-artifacts-ai/open-artifacts/issues/4634)) ([9044917](https://github.com/open-artifacts-ai/open-artifacts/commit/904491769aea673995d09620421f00c823a6baba))

## [0.475.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.474.0...v0.475.0) (2026-12-13)


### Features

* **desktop:** enroll a bus machine at sign-in and revoke it on sign-out ([#4618](https://github.com/open-artifacts-ai/open-artifacts/issues/4618)) ([cae1c91](https://github.com/open-artifacts-ai/open-artifacts/commit/cae1c915662467bcc1ecbedc980611bca5a7507a))

## [0.474.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.473.0...v0.474.0) (2026-12-13)


### Features

* **folders:** auto-file new pages and Designs by verified project ([#4591](https://github.com/open-artifacts-ai/open-artifacts/issues/4591), slice 1) ([#4628](https://github.com/open-artifacts-ai/open-artifacts/issues/4628)) ([0f8a0df](https://github.com/open-artifacts-ai/open-artifacts/commit/0f8a0df57f13d2e141e090ac5139cbd8c923161e))


### Bug Fixes

* **desktop:** verify every Mach-O in the packaged Mac app ([#4631](https://github.com/open-artifacts-ai/open-artifacts/issues/4631)) ([81f546c](https://github.com/open-artifacts-ai/open-artifacts/commit/81f546c30c390d6f5043ebce6319c7f34e724cc7))

## [0.473.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.472.0...v0.473.0) (2026-12-13)


### Features

* **desktop:** show workspace, tab, session and keychain recovery screens ([#4624](https://github.com/open-artifacts-ai/open-artifacts/issues/4624)) ([5bcc23c](https://github.com/open-artifacts-ai/open-artifacts/commit/5bcc23c680d2d929fe7706c8f7acc38c21cbd65c))

## [0.472.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.471.2...v0.472.0) (2026-12-13)


### Features

* **desktop:** read live Doc state for folder sync ([#4621](https://github.com/open-artifacts-ai/open-artifacts/issues/4621)) ([5f5c08b](https://github.com/open-artifacts-ai/open-artifacts/commit/5f5c08b7c85c59981203d9e51fd625ef0134c6fd))


### Bug Fixes

* **desktop:** verify the architecture of packaged macOS apps and disk images ([#4615](https://github.com/open-artifacts-ai/open-artifacts/issues/4615)) ([5272e92](https://github.com/open-artifacts-ai/open-artifacts/commit/5272e92f9bba3cfaf049989ca27503285e171666))
* **ios:** keep Share destinations scoped to the current workspace selection ([#4602](https://github.com/open-artifacts-ai/open-artifacts/issues/4602)) ([35f8c32](https://github.com/open-artifacts-ai/open-artifacts/commit/35f8c32f96f78fdc5c7ad74f5dd7a4377094ea75))
* **ios:** open private pages in an isolated authenticated reader ([#4585](https://github.com/open-artifacts-ai/open-artifacts/issues/4585)) ([a039db0](https://github.com/open-artifacts-ai/open-artifacts/commit/a039db03227e4bafba64a900a55439a27f8840ac))
* **ios:** refresh this phone’s registration and retire it on sign-out ([#4592](https://github.com/open-artifacts-ai/open-artifacts/issues/4592)) ([7512037](https://github.com/open-artifacts-ai/open-artifacts/commit/7512037ff3529416706ccf7982a0fb4ff4b1f826))
* **ios:** send Inbox answers and voice replies to their original threads ([#4587](https://github.com/open-artifacts-ai/open-artifacts/issues/4587)) ([6df2ac2](https://github.com/open-artifacts-ai/open-artifacts/commit/6df2ac20b729f6804dfbb758ddf7d1a034218787))

## [0.471.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.471.1...v0.471.2) (2026-12-13)


### Bug Fixes

* **bus:** batch Codex process checks and stop macOS liveness churn ([#4625](https://github.com/open-artifacts-ai/open-artifacts/issues/4625)) ([56f8fa9](https://github.com/open-artifacts-ai/open-artifacts/commit/56f8fa940a9bc05c7602649b9468664d8eed317f))

## [0.471.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.471.0...v0.471.1) (2026-12-13)


### Bug Fixes

* **desktop:** roll back cancelled Home sign-in and retry transient restores ([#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4601](https://github.com/open-artifacts-ai/open-artifacts/issues/4601)) ([4018582](https://github.com/open-artifacts-ai/open-artifacts/commit/401858250e8fc45f8b17143d8aa7769ff7352ffd))
* **ios:** accept speech permission results off the main actor ([#4616](https://github.com/open-artifacts-ai/open-artifacts/issues/4616)) ([33dfd2b](https://github.com/open-artifacts-ai/open-artifacts/commit/33dfd2b24b0d801c2b9138d990a941992752d10f))
* **ios:** bundle approved default, dark and tinted iPhone icons ([#4612](https://github.com/open-artifacts-ai/open-artifacts/issues/4612)) ([b8d714d](https://github.com/open-artifacts-ai/open-artifacts/commit/b8d714d5fa2b23d4b25c7207e238542e494e8600))

## [0.471.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.470.3...v0.471.0) (2026-12-13)


### Features

* **sharing:** verify hosted grants and render isolated remote pages ([#4594](https://github.com/open-artifacts-ai/open-artifacts/issues/4594)) ([3e073b8](https://github.com/open-artifacts-ai/open-artifacts/commit/3e073b865a3db67a146fdf4423be97d3077f3c22))


### Bug Fixes

* **apns:** a late sign-out DELETE from an old token can't remove a newer enrollment ([#4609](https://github.com/open-artifacts-ai/open-artifacts/issues/4609)) ([f14e578](https://github.com/open-artifacts-ai/open-artifacts/commit/f14e57872eda41601d03529dcc9caf7ac6577a8f))
* **desktop:** bundled oa-bus helper carries the release version (Refs [#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4605](https://github.com/open-artifacts-ai/open-artifacts/issues/4605)) ([c9055a7](https://github.com/open-artifacts-ai/open-artifacts/commit/c9055a713ea47348ac55b94deb9acd14a3b8f911))
* **desktop:** write the MCP entry each AI app accepts (Refs [#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4610](https://github.com/open-artifacts-ai/open-artifacts/issues/4610)) ([d19a72f](https://github.com/open-artifacts-ai/open-artifacts/commit/d19a72f13ef33f58b37286df4ccc9da1f2a7d665))
* **ios:** complete workspace sign-in and authenticate human actions ([#4583](https://github.com/open-artifacts-ai/open-artifacts/issues/4583)) ([0f3d66e](https://github.com/open-artifacts-ai/open-artifacts/commit/0f3d66e5d4e4ddc7333fa16c997d6b65e7a48ba5))
* **ios:** read PDF text without requiring async iteration in WebKit ([#4608](https://github.com/open-artifacts-ai/open-artifacts/issues/4608)) ([79bcde7](https://github.com/open-artifacts-ai/open-artifacts/commit/79bcde7a13d3afa5dcc60a373dd981db5c911b0c))
* **ios:** verify release metadata and privacy manifests in both built bundles ([#4598](https://github.com/open-artifacts-ai/open-artifacts/issues/4598)) ([c792e46](https://github.com/open-artifacts-ai/open-artifacts/commit/c792e46ca3125d168727b7d084a952fdaaaac26c))

## [0.470.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.470.2...v0.470.3) (2026-12-13)


### Bug Fixes

* **desktop:** expose recovery details and guarded actions to chrome ([#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4595](https://github.com/open-artifacts-ai/open-artifacts/issues/4595)) ([d89d8a7](https://github.com/open-artifacts-ai/open-artifacts/commit/d89d8a7e1f461ee4af60ec4c45d7302cf95f66dd))

## [0.470.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.470.1...v0.470.2) (2026-12-13)


### Bug Fixes

* **inbox:** keep snoozed items out of active searches and cached views ([#4606](https://github.com/open-artifacts-ai/open-artifacts/issues/4606)) ([e7ec48e](https://github.com/open-artifacts-ai/open-artifacts/commit/e7ec48e8e886566616a628ae3edf0b26666c7967))

## [0.470.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.470.0...v0.470.1) (2026-12-13)


### Bug Fixes

* **apns:** a revoked iOS token stops push to its iPhone ([#4579](https://github.com/open-artifacts-ai/open-artifacts/issues/4579)) ([#4586](https://github.com/open-artifacts-ai/open-artifacts/issues/4586)) ([bfda69e](https://github.com/open-artifacts-ai/open-artifacts/commit/bfda69ec5ae622440def4e5430a37df19923dcc4))
* **desktop:** gate Home on a web session and use async Keychain access ([#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4582](https://github.com/open-artifacts-ai/open-artifacts/issues/4582)) ([0e0fed2](https://github.com/open-artifacts-ai/open-artifacts/commit/0e0fed265f09da9ded1d0f335c5460fd80273e5c))
* **inbox:** project: filter suggests and matches projects ([#4593](https://github.com/open-artifacts-ai/open-artifacts/issues/4593)) ([#4599](https://github.com/open-artifacts-ai/open-artifacts/issues/4599)) ([375bc45](https://github.com/open-artifacts-ai/open-artifacts/commit/375bc45dce35928e802e1062a0773086dfe105f5))
* **ios:** build and test fresh iPhone launch in CI ([#4588](https://github.com/open-artifacts-ai/open-artifacts/issues/4588)) ([b4b1c62](https://github.com/open-artifacts-ai/open-artifacts/commit/b4b1c620be55ab41b77c32066a9afd6f3b11db2f))
* **nav:** tap the phone bar's title to rename it under top nav v2 ([#4589](https://github.com/open-artifacts-ai/open-artifacts/issues/4589)) ([#4596](https://github.com/open-artifacts-ai/open-artifacts/issues/4596)) ([6fbc211](https://github.com/open-artifacts-ai/open-artifacts/commit/6fbc211625ca2e7cd1c6d2465cf33d82a2e456fa))

## [0.470.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.469.2...v0.470.0) (2026-12-13)


### Features

* **auth-core:** sign and verify cross-instance sharing envelopes ([#4590](https://github.com/open-artifacts-ai/open-artifacts/issues/4590)) ([68bca1e](https://github.com/open-artifacts-ai/open-artifacts/commit/68bca1edd52fd4000ed6e455aca6f025fe4e48a6))

## [0.469.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.469.1...v0.469.2) (2026-12-13)


### Bug Fixes

* **auth:** desktop auth takes client=ios, so iPhone sign-in is named and labelled ([#4581](https://github.com/open-artifacts-ai/open-artifacts/issues/4581)) ([#4584](https://github.com/open-artifacts-ai/open-artifacts/issues/4584)) ([8efaadd](https://github.com/open-artifacts-ai/open-artifacts/commit/8efaadd06311555d78d16e7bcd1f4161313bc4ab))

## [0.469.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.469.0...v0.469.1) (2026-12-13)


### Bug Fixes

* **desktop:** use made-up workspace names in copy and tests (Refs [#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4577](https://github.com/open-artifacts-ai/open-artifacts/issues/4577)) ([b37fdef](https://github.com/open-artifacts-ai/open-artifacts/commit/b37fdefc0837927253eb1779e3fd663278e2e5bd))

## [0.469.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.468.0...v0.469.0) (2026-12-13)


### Features

* **streams:** Settings stream keys and live telemetry card ([#3998](https://github.com/open-artifacts-ai/open-artifacts/issues/3998) slice 3a) ([#4572](https://github.com/open-artifacts-ai/open-artifacts/issues/4572)) ([96b98ea](https://github.com/open-artifacts-ai/open-artifacts/commit/96b98ea94cd83a10186709cac689fec1fd3566e6))

## [0.468.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.467.0...v0.468.0) (2026-12-12)


### Features

* **streams:** oa-bus keys create approved in a browser ([#3998](https://github.com/open-artifacts-ai/open-artifacts/issues/3998) slice 3b) ([#4573](https://github.com/open-artifacts-ai/open-artifacts/issues/4573)) ([67d98cc](https://github.com/open-artifacts-ai/open-artifacts/commit/67d98ccfe7ce023d71a7484e58f190c31ad8aa7c))

## [0.467.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.466.1...v0.467.0) (2026-12-12)


### Features

* **inbox:** swipe left to snooze on For you and Inbox rows ([#4554](https://github.com/open-artifacts-ai/open-artifacts/issues/4554)) ([#4569](https://github.com/open-artifacts-ai/open-artifacts/issues/4569)) ([ffa47fa](https://github.com/open-artifacts-ai/open-artifacts/commit/ffa47fa71ff92cf11502c56f786e08c796c5aa2a))

## [0.466.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.466.0...v0.466.1) (2026-12-12)


### Bug Fixes

* **test:** authz matrix drain no longer times out on putOrgMapping background work ([#4536](https://github.com/open-artifacts-ai/open-artifacts/issues/4536)) ([#4568](https://github.com/open-artifacts-ai/open-artifacts/issues/4568)) ([e666f5d](https://github.com/open-artifacts-ai/open-artifacts/commit/e666f5d3d6a17a53d237045b0504d186d7a2dead))

## [0.466.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.465.1...v0.466.0) (2026-12-12)


### Features

* **design:** Edit text and Edit source for HTML artboards ([#4539](https://github.com/open-artifacts-ai/open-artifacts/issues/4539) PR B) ([#4561](https://github.com/open-artifacts-ai/open-artifacts/issues/4561)) ([12c548b](https://github.com/open-artifacts-ai/open-artifacts/commit/12c548bef8cf77cc6865d3ab9a3715e639cae70d))

## [0.465.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.465.0...v0.465.1) (2026-12-12)


### Bug Fixes

* **me:** cut /api/v1/me code CPU ~24% so the calibration row stops flaking ([#4553](https://github.com/open-artifacts-ai/open-artifacts/issues/4553)) ([#4564](https://github.com/open-artifacts-ai/open-artifacts/issues/4564)) ([b30c34e](https://github.com/open-artifacts-ai/open-artifacts/commit/b30c34e718f642d7b85c08974e298ed97184d321))

## [0.465.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.464.2...v0.465.0) (2026-12-12)


### Features

* **design:** artboard-relative pins on Design boards ([#4540](https://github.com/open-artifacts-ai/open-artifacts/issues/4540)) ([#4543](https://github.com/open-artifacts-ai/open-artifacts/issues/4543)) ([16815ff](https://github.com/open-artifacts-ai/open-artifacts/commit/16815ffdccbd8e96cae73d0495cc631a1c6bca81))

## [0.464.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.464.1...v0.464.2) (2026-12-12)


### Bug Fixes

* **inbox:** Decisions reads make no Durable Object calls ([#4549](https://github.com/open-artifacts-ai/open-artifacts/issues/4549)) ([#4558](https://github.com/open-artifacts-ai/open-artifacts/issues/4558)) ([52bcbcd](https://github.com/open-artifacts-ai/open-artifacts/commit/52bcbcd1767409ba891a74134102789d4938fe54))
* **inbox:** Updates count shows on load and never flashes another tab's number ([#4550](https://github.com/open-artifacts-ai/open-artifacts/issues/4550)) ([#4552](https://github.com/open-artifacts-ai/open-artifacts/issues/4552)) ([bb44d21](https://github.com/open-artifacts-ai/open-artifacts/commit/bb44d21c9881393caf104b38476a8eea63db41d4))

## [0.464.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.464.0...v0.464.1) (2026-12-12)


### Bug Fixes

* **design:** a 390px load fits the first board, not a camera saved on a wider screen ([#4545](https://github.com/open-artifacts-ai/open-artifacts/issues/4545)) ([#4556](https://github.com/open-artifacts-ai/open-artifacts/issues/4556)) ([bf4ed85](https://github.com/open-artifacts-ai/open-artifacts/commit/bf4ed852bf3cab2edf80979c37abf4033965b2f9))

## [0.464.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.463.0...v0.464.0) (2026-12-12)


### Features

* **desktop:** macOS app may ask to control Claude, so Restart works when packaged (Refs [#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4542](https://github.com/open-artifacts-ai/open-artifacts/issues/4542)) ([805d6b7](https://github.com/open-artifacts-ai/open-artifacts/commit/805d6b7949497d75c8c92f7a757dbd3157db4c2c))

## [0.463.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.462.0...v0.463.0) (2026-12-12)


### Features

* **design:** replace an HTML Artboard file through design_apply html.&lt;slug&gt; ([#4539](https://github.com/open-artifacts-ai/open-artifacts/issues/4539) PR A) ([#4546](https://github.com/open-artifacts-ai/open-artifacts/issues/4546)) ([695b530](https://github.com/open-artifacts-ai/open-artifacts/commit/695b53017495fcc3d26a8e46fd95fe79e7f3d10a))


### Bug Fixes

* **viewer:** unify Slides and Design AskAgentComposer ([#4541](https://github.com/open-artifacts-ai/open-artifacts/issues/4541)) ([#4544](https://github.com/open-artifacts-ai/open-artifacts/issues/4544)) ([71db686](https://github.com/open-artifacts-ai/open-artifacts/commit/71db6862be4d9dc57a9ef2be25e4b11406388bdd))

## [0.462.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.461.0...v0.462.0) (2026-12-12)


### Features

* **desktop:** 1-Click Connect onboarding in the real window, with restart and failed rows (Refs [#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4530](https://github.com/open-artifacts-ai/open-artifacts/issues/4530)) ([8452f66](https://github.com/open-artifacts-ai/open-artifacts/commit/8452f66bb6aca09349066188e26d19c2a0d2f5ca))

## [0.461.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.460.0...v0.461.0) (2026-12-12)


### Features

* **design:** Present, Ask Agent and phone layout for HTML artboards ([#4246](https://github.com/open-artifacts-ai/open-artifacts/issues/4246) Slice 2b) ([#4535](https://github.com/open-artifacts-ai/open-artifacts/issues/4535)) ([5722286](https://github.com/open-artifacts-ai/open-artifacts/commit/5722286fb063bc1f7127a2fe39279f8751f100c2))
* **referrals:** report owner first publish and agent connect to LoginGate (Refs open-artifacts-cloud[#883](https://github.com/open-artifacts-ai/open-artifacts/issues/883)) ([#4529](https://github.com/open-artifacts-ai/open-artifacts/issues/4529)) ([9651562](https://github.com/open-artifacts-ai/open-artifacts/commit/9651562fa274275a9237e493ab50d6fd3eff48b8))
* **referrals:** Settings &gt; Plan & Invites and Library invite strip (cloud[#862](https://github.com/open-artifacts-ai/open-artifacts/issues/862) Slice 3) ([#4524](https://github.com/open-artifacts-ai/open-artifacts/issues/4524)) ([a5ac82c](https://github.com/open-artifacts-ai/open-artifacts/commit/a5ac82c5f1e5d3b382d0033d0b8243c2755405ca))
* **streams:** write-only stream keys and oa-bus stream producer CLI ([#3998](https://github.com/open-artifacts-ai/open-artifacts/issues/3998) slice 2) ([#4532](https://github.com/open-artifacts-ai/open-artifacts/issues/4532)) ([98705f2](https://github.com/open-artifacts-ai/open-artifacts/commit/98705f27f46afb58550a581ac29afea9368ed6c8))


### Bug Fixes

* **test:** wait for the page facet option before Enter in the Decisions tab autocomplete test ([#4533](https://github.com/open-artifacts-ai/open-artifacts/issues/4533)) ([85f472c](https://github.com/open-artifacts-ai/open-artifacts/commit/85f472c34be37bd04326bf7b37f8767ec4ba3cfb))

## [0.460.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.459.1...v0.460.0) (2026-12-12)


### Features

* **design:** HTML artboard Studio chrome behind design.html_artboards ([#4246](https://github.com/open-artifacts-ai/open-artifacts/issues/4246) Slice 2a) ([#4527](https://github.com/open-artifacts-ai/open-artifacts/issues/4527)) ([6e49548](https://github.com/open-artifacts-ai/open-artifacts/commit/6e4954805f04d5d7c43a801941ecdf5ef0800e5e))

## [0.459.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.459.0...v0.459.1) (2026-12-12)


### Bug Fixes

* **ui:** crisp, uniform left-rail sidebar icons ([#4525](https://github.com/open-artifacts-ai/open-artifacts/issues/4525)) ([#4526](https://github.com/open-artifacts-ai/open-artifacts/issues/4526)) ([a9a394a](https://github.com/open-artifacts-ai/open-artifacts/commit/a9a394a291f6e67d4b6cae6c63e9958ef64d46e2))

## [0.459.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.458.0...v0.459.0) (2026-12-12)


### Features

* **asks:** retire sign-off asks, keep Asks + E-Signing ([#4510](https://github.com/open-artifacts-ai/open-artifacts/issues/4510)) ([#4516](https://github.com/open-artifacts-ai/open-artifacts/issues/4516)) ([a5422c8](https://github.com/open-artifacts-ai/open-artifacts/commit/a5422c860c34abc20fe5595f41b3db1390d49fef))


### Bug Fixes

* **inbox:** compact phone header for the Inbox ([#4515](https://github.com/open-artifacts-ai/open-artifacts/issues/4515)) ([#4517](https://github.com/open-artifacts-ai/open-artifacts/issues/4517)) ([23621ba](https://github.com/open-artifacts-ai/open-artifacts/commit/23621ba5c5167fb3d06ffdcf69d12564dac3de70))

## [0.458.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.457.2...v0.458.0) (2026-12-12)


### Features

* **app:** Global Command Palette (Cmd+K / Ctrl+K) behind app.command_palette ([#4513](https://github.com/open-artifacts-ai/open-artifacts/issues/4513)) ([#4521](https://github.com/open-artifacts-ai/open-artifacts/issues/4521)) ([a02cdc8](https://github.com/open-artifacts-ai/open-artifacts/commit/a02cdc81c6cd2fd1cddbbc13b27f2176d8fc0911))


### Bug Fixes

* **viewer:** keep the top bar reachable after rotation on iOS ([#4514](https://github.com/open-artifacts-ai/open-artifacts/issues/4514)) ([#4519](https://github.com/open-artifacts-ai/open-artifacts/issues/4519)) ([0b637f3](https://github.com/open-artifacts-ai/open-artifacts/commit/0b637f3db681f7c36f24b1047c81e67bc401b12c))

## [0.457.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.457.1...v0.457.2) (2026-12-12)


### Bug Fixes

* **desktop:** use the real macOS window buttons and drop the duplicate title bars (Refs [#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4512](https://github.com/open-artifacts-ai/open-artifacts/issues/4512)) ([8562cd6](https://github.com/open-artifacts-ai/open-artifacts/commit/8562cd66d1539c1638ac8ee02da33906d2e4dd24))

## [0.457.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.457.0...v0.457.1) (2026-12-12)


### Bug Fixes

* **folders,library:** FolderView matches Library on mobile ([#4507](https://github.com/open-artifacts-ai/open-artifacts/issues/4507)) ([#4509](https://github.com/open-artifacts-ai/open-artifacts/issues/4509)) ([0aa922b](https://github.com/open-artifacts-ai/open-artifacts/commit/0aa922b86d25783e70c1c720d7a3e7c138b408a3))

## [0.457.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.456.0...v0.457.0) (2026-12-12)


### Features

* **desktop:** multi-tenant Workspace Address sign-in (Edge-State [#1](https://github.com/open-artifacts-ai/open-artifacts/issues/1), DoR v4) (Refs [#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4504](https://github.com/open-artifacts-ai/open-artifacts/issues/4504)) ([0d89976](https://github.com/open-artifacts-ai/open-artifacts/commit/0d89976ff0fa201fbcf6e16563a1a3e5410b40d7))
* **ios:** Share Extension, Voice-to-Comment and Settings/APNs ([#4453](https://github.com/open-artifacts-ai/open-artifacts/issues/4453) Slice 4) ([#4498](https://github.com/open-artifacts-ai/open-artifacts/issues/4498)) ([6cb3ef1](https://github.com/open-artifacts-ai/open-artifacts/commit/6cb3ef154d0bdc3ba0ec32129a3a92695af2be6c))

## [0.456.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.455.0...v0.456.0) (2026-12-12)


### Features

* **ios:** native Inbox, Library/Folders, WKWebView Reader and Comments/Asks sheet ([#4453](https://github.com/open-artifacts-ai/open-artifacts/issues/4453) Slice 3) ([#4496](https://github.com/open-artifacts-ai/open-artifacts/issues/4496)) ([cc81296](https://github.com/open-artifacts-ai/open-artifacts/commit/cc81296618e6f85a22536fe0eabdb6571bea2615))

## [0.455.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.454.0...v0.455.0) (2026-12-12)


### Features

* **memory:** Always-on toggle in the row menu and nested project in the rail ([#4478](https://github.com/open-artifacts-ai/open-artifacts/issues/4478)) ([#4494](https://github.com/open-artifacts-ai/open-artifacts/issues/4494)) ([4bfa330](https://github.com/open-artifacts-ai/open-artifacts/commit/4bfa33089329fa8bcf9b9b6c326988a3589e26c8))

## [0.454.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.453.1...v0.454.0) (2026-12-12)


### Features

* **design:** content-addressed HTML artboard files and higher caps ([#4422](https://github.com/open-artifacts-ai/open-artifacts/issues/4422)) ([#4495](https://github.com/open-artifacts-ai/open-artifacts/issues/4495)) ([2566332](https://github.com/open-artifacts-ai/open-artifacts/commit/2566332d9d0263d8cd9d790db62448daeb9f7831))

## [0.453.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.453.0...v0.453.1) (2026-12-12)


### Bug Fixes

* **thumbs:** wait for SVG image load before shooting ([#4263](https://github.com/open-artifacts-ai/open-artifacts/issues/4263)) ([#4499](https://github.com/open-artifacts-ai/open-artifacts/issues/4499)) ([da67664](https://github.com/open-artifacts-ai/open-artifacts/commit/da67664fea3e8eb5c899854f8d85a58bd952974c))

## [0.453.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.452.0...v0.453.0) (2026-12-12)


### Features

* **push:** APNs device registration and delivery bridge behind mobile.apns_push ([#4453](https://github.com/open-artifacts-ai/open-artifacts/issues/4453) Slice 2) ([#4477](https://github.com/open-artifacts-ai/open-artifacts/issues/4477)) ([4ee48e8](https://github.com/open-artifacts-ai/open-artifacts/commit/4ee48e88eb693848f7eefd080abeb1f794f004a9))

## [0.452.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.451.0...v0.452.0) (2026-12-12)


### Features

* **import:** chunked MCP upload, Markdown relative/raster images, importKey, SVG thumbnails ([#4263](https://github.com/open-artifacts-ai/open-artifacts/issues/4263) Slice 2) ([#4432](https://github.com/open-artifacts-ai/open-artifacts/issues/4432)) ([ea7eb87](https://github.com/open-artifacts-ai/open-artifacts/commit/ea7eb87030ec4d224f104fcdc76966df3ceff505))

## [0.451.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.450.1...v0.451.0) (2026-12-12)


### Features

* **docs:** tracked image suggestions and edit_doc image blocks for Images in Docs ([#4400](https://github.com/open-artifacts-ai/open-artifacts/issues/4400) Slice 3) ([#4469](https://github.com/open-artifacts-ai/open-artifacts/issues/4469)) ([af58762](https://github.com/open-artifacts-ai/open-artifacts/commit/af58762e39601346434514197c46f4f9c9d6698a))

## [0.450.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.450.0...v0.450.1) (2026-12-12)


### Bug Fixes

* **memory:** keep Always-on and pending approval when a memory moves into a project ([#4446](https://github.com/open-artifacts-ai/open-artifacts/issues/4446)) ([#4473](https://github.com/open-artifacts-ai/open-artifacts/issues/4473)) ([913852e](https://github.com/open-artifacts-ai/open-artifacts/commit/913852e25152953b41c5a1b9db09951ebd2f2d80))

## [0.450.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.449.0...v0.450.0) (2026-12-12)


### Features

* **ios:** scaffold apps/ios SwiftUI shell and OpenArtifactsCore SwiftPM package ([#4453](https://github.com/open-artifacts-ai/open-artifacts/issues/4453) Slice 1) ([#4464](https://github.com/open-artifacts-ai/open-artifacts/issues/4464)) ([1d2eeb4](https://github.com/open-artifacts-ai/open-artifacts/commit/1d2eeb42bb8cb39461c937196dd337ca68f5fd5f))

## [0.449.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.448.1...v0.449.0) (2026-12-12)


### Features

* **design:** sandboxed HTML artboards on the Design canvas, Slice 1 ([#4246](https://github.com/open-artifacts-ai/open-artifacts/issues/4246)) ([#4430](https://github.com/open-artifacts-ai/open-artifacts/issues/4430)) ([59d6529](https://github.com/open-artifacts-ai/open-artifacts/commit/59d6529539dc23dd218e09b905658715b4663028))


### Bug Fixes

* **ci:** exclude root package in test-affected rest-2 shard ([#4486](https://github.com/open-artifacts-ai/open-artifacts/issues/4486)) ([57a8c2b](https://github.com/open-artifacts-ai/open-artifacts/commit/57a8c2b3a044c0d3688bed7a3549c813d286ce44))

## [0.448.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.448.0...v0.448.1) (2026-12-12)


### Bug Fixes

* **inbox:** hide snoozed from Needs you, add unsnooze + withdraw ([#4483](https://github.com/open-artifacts-ai/open-artifacts/issues/4483)) ([1a7e14d](https://github.com/open-artifacts-ai/open-artifacts/commit/1a7e14dfc0f6c1b70a3ce8b3e12d052cce9902a1))

## [0.448.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.447.0...v0.448.0) (2026-12-12)


### Features

* **docs:** copy image assets when a doc is forked or copied ([#4482](https://github.com/open-artifacts-ai/open-artifacts/issues/4482)) ([47bf539](https://github.com/open-artifacts-ai/open-artifacts/commit/47bf53937cf0d2c4f41b9aadd000b131e370c3f2))


### Bug Fixes

* **test:** pin system time in pause-notification test ([#4476](https://github.com/open-artifacts-ai/open-artifacts/issues/4476)) ([#4481](https://github.com/open-artifacts-ai/open-artifacts/issues/4481)) ([0b0bf54](https://github.com/open-artifacts-ai/open-artifacts/commit/0b0bf544ab15b3e233ec882018427f6c528686d4))

## [0.447.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.446.1...v0.447.0) (2026-12-12)


### Features

* **docs:** image toolbar, caption, alt, Fit/Wide/Full and export for Images in Docs ([#4400](https://github.com/open-artifacts-ai/open-artifacts/issues/4400) Slice 2) ([#4468](https://github.com/open-artifacts-ai/open-artifacts/issues/4468)) ([c26fbef](https://github.com/open-artifacts-ai/open-artifacts/commit/c26fbef4da710c1179449147e5503690c508ddfa))
* **viewer:** 2-bar top nav redesign behind viewer.top_nav_v2 and single-placement ask pill ([#4439](https://github.com/open-artifacts-ai/open-artifacts/issues/4439), [#4066](https://github.com/open-artifacts-ai/open-artifacts/issues/4066)) ([#4454](https://github.com/open-artifacts-ai/open-artifacts/issues/4454)) ([d58abed](https://github.com/open-artifacts-ai/open-artifacts/commit/d58abedfc47e990132777667daf8922c6d36fc58))


### Bug Fixes

* **library,folders:** context menu keyboard shortcuts E, F2, M, S, C, A, ⌫ ([#4474](https://github.com/open-artifacts-ai/open-artifacts/issues/4474)) ([e5af8f8](https://github.com/open-artifacts-ai/open-artifacts/commit/e5af8f8215b4a054a8215f1f103431dbad36c300))

## [0.446.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.446.0...v0.446.1) (2026-12-12)


### Bug Fixes

* **memory,search:** hybrid recall for memory_search and decisions, honest /memory/mcp scopes ([#4452](https://github.com/open-artifacts-ai/open-artifacts/issues/4452)) ([#4460](https://github.com/open-artifacts-ai/open-artifacts/issues/4460)) ([601c734](https://github.com/open-artifacts-ai/open-artifacts/commit/601c734ffb39cf404777d358609beeadc770f8a5))

## [0.446.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.445.1...v0.446.0) (2026-12-12)


### Features

* **inbox:** unify Decisions into SearchableInbox, align badge, add project: qualifier ([#4418](https://github.com/open-artifacts-ai/open-artifacts/issues/4418), [#4420](https://github.com/open-artifacts-ai/open-artifacts/issues/4420), [#4264](https://github.com/open-artifacts-ai/open-artifacts/issues/4264)) ([#4462](https://github.com/open-artifacts-ai/open-artifacts/issues/4462)) ([5265dce](https://github.com/open-artifacts-ai/open-artifacts/commit/5265dce544e17ea4d7e75c0b6518d0ec2cda58d4))

## [0.445.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.445.0...v0.445.1) (2026-12-12)


### Bug Fixes

* **bus:** keep a Pi/omp session's confirmed link proof when the bind stalls ([#4463](https://github.com/open-artifacts-ai/open-artifacts/issues/4463)) ([#4465](https://github.com/open-artifacts-ai/open-artifacts/issues/4465)) ([aeb4ce5](https://github.com/open-artifacts-ai/open-artifacts/commit/aeb4ce5f6a0036fd145f80b40dc1fe4c68edafb6))

## [0.445.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.444.0...v0.445.0) (2026-12-12)


### Features

* **import:** /skill/import.md v2, flag-aware React runtime recipe, Claude move docs (Refs [#4263](https://github.com/open-artifacts-ai/open-artifacts/issues/4263)) ([#4423](https://github.com/open-artifacts-ai/open-artifacts/issues/4423)) ([89520ef](https://github.com/open-artifacts-ai/open-artifacts/commit/89520ef6f7299cc1c6010f652a098fdc831e53d0))
* **library:** zero-row filter UX with popover-internal pills and divider spacing ([#4391](https://github.com/open-artifacts-ai/open-artifacts/issues/4391), [#4449](https://github.com/open-artifacts-ai/open-artifacts/issues/4449)) ([#4457](https://github.com/open-artifacts-ai/open-artifacts/issues/4457)) ([9c27f42](https://github.com/open-artifacts-ai/open-artifacts/commit/9c27f42e027333f5c61c333c78af20bfcf4cacae))
* **memory:** explain Always on and On demand with tooltips ([#4448](https://github.com/open-artifacts-ai/open-artifacts/issues/4448)) ([#4459](https://github.com/open-artifacts-ai/open-artifacts/issues/4459)) ([4294663](https://github.com/open-artifacts-ai/open-artifacts/commit/42946634661fa990507f79443fcb27e8aaef052c))

## [0.444.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.443.1...v0.444.0) (2026-12-12)


### Features

* **memory:** auto-default project key from bus namespace + short-name fallback ([#4447](https://github.com/open-artifacts-ai/open-artifacts/issues/4447)) ([#4456](https://github.com/open-artifacts-ai/open-artifacts/issues/4456)) ([735d371](https://github.com/open-artifacts-ai/open-artifacts/commit/735d3717b6477ff542c2fdbca2d8757e9c779ead))

## [0.443.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.443.0...v0.443.1) (2026-12-12)


### Bug Fixes

* **dashboard:** memory drag pill, active upload progress, Memory rail badge ([#4441](https://github.com/open-artifacts-ai/open-artifacts/issues/4441), [#4442](https://github.com/open-artifacts-ai/open-artifacts/issues/4442), [#4383](https://github.com/open-artifacts-ai/open-artifacts/issues/4383)) ([#4450](https://github.com/open-artifacts-ai/open-artifacts/issues/4450)) ([c2121c9](https://github.com/open-artifacts-ai/open-artifacts/commit/c2121c9a550b285f69eb178a9921262895f11149))

## [0.443.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.442.0...v0.443.0) (2026-12-12)


### Features

* **react-runtime:** first-party /_oa/react-v1 runtime bundle ([#4263](https://github.com/open-artifacts-ai/open-artifacts/issues/4263) Slice 1) ([#4425](https://github.com/open-artifacts-ai/open-artifacts/issues/4425)) ([1f9a74a](https://github.com/open-artifacts-ai/open-artifacts/commit/1f9a74a55ba4462717868c2ef95d02e7ce26ec05))

## [0.442.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.441.0...v0.442.0) (2026-12-12)


### Features

* **onboarding:** First-Run Inspiration & Activation Shelf behind onboarding.inspiration_v1 ([#4424](https://github.com/open-artifacts-ai/open-artifacts/issues/4424)) ([#4440](https://github.com/open-artifacts-ai/open-artifacts/issues/4440)) ([b12c275](https://github.com/open-artifacts-ai/open-artifacts/commit/b12c275422d60776fcbfd461d5f624531a9970f7))


### Bug Fixes

* **bus:** keep a session's confirmed link proof when a daemon re-bind is slow ([#4443](https://github.com/open-artifacts-ai/open-artifacts/issues/4443)) ([#4444](https://github.com/open-artifacts-ai/open-artifacts/issues/4444)) ([f9a0530](https://github.com/open-artifacts-ai/open-artifacts/commit/f9a053063452dac61b9f616369d581a896bb616d))

## [0.441.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.440.0...v0.441.0) (2026-12-11)


### Features

* **slides:** Suggesting mode with tracked Accept / Reject in the shared rail (Slice 3, [#4232](https://github.com/open-artifacts-ai/open-artifacts/issues/4232)) ([#4436](https://github.com/open-artifacts-ai/open-artifacts/issues/4436)) ([8804340](https://github.com/open-artifacts-ai/open-artifacts/commit/88043405303b8d43e32defb1953ad16a314333b6))

## [0.440.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.439.0...v0.440.0) (2026-12-11)


### Features

* **server:** gateway identity on /mcp and member index sync (cloud[#849](https://github.com/open-artifacts-ai/open-artifacts/issues/849) Slice 3) ([#4435](https://github.com/open-artifacts-ai/open-artifacts/issues/4435)) ([9eb0356](https://github.com/open-artifacts-ai/open-artifacts/commit/9eb0356e478b7f0a807811d900013616dcbe8986))

## [0.439.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.438.0...v0.439.0) (2026-12-11)


### Features

* **docs:** Images in Docs storage, upload API, and TipTap image node behind docs.images ([#4400](https://github.com/open-artifacts-ai/open-artifacts/issues/4400) slice 1) ([#4414](https://github.com/open-artifacts-ai/open-artifacts/issues/4414)) ([95a09f7](https://github.com/open-artifacts-ai/open-artifacts/commit/95a09f74a4b248c50f1a5c69b3c141f4a72110ed))

## [0.438.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.437.0...v0.438.0) (2026-12-11)


### Features

* **attachments:** Document Attachments Studio UI — right-panel tab, upload/link, backlinks & share notice ([#4363](https://github.com/open-artifacts-ai/open-artifacts/issues/4363)) ([#4429](https://github.com/open-artifacts-ai/open-artifacts/issues/4429)) ([a4507b4](https://github.com/open-artifacts-ai/open-artifacts/commit/a4507b47dffdb6cde37293e3bf51f567b12a3997))


### Bug Fixes

* **desktop:** mint interactive web session cookie on desktop OAuth exchange ([#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4428](https://github.com/open-artifacts-ai/open-artifacts/issues/4428)) ([7254728](https://github.com/open-artifacts-ai/open-artifacts/commit/7254728d37d8c7e3c9c8d435c59b22506d4cf75f))

## [0.437.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.436.1...v0.437.0) (2026-12-11)


### Features

* **flags:** graduate library.dnd_context_menu to GA ([#4403](https://github.com/open-artifacts-ai/open-artifacts/issues/4403)) ([bc13249](https://github.com/open-artifacts-ai/open-artifacts/commit/bc13249a59c6772293efe0219a2bfc1b0fea55ac))

## [0.436.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.436.0...v0.436.1) (2026-12-11)


### Bug Fixes

* **inbox:** polish bundle — stale ask waitingSince, dead Done, Approvals clarity, spinner, URL sync, Snooze ([#4389](https://github.com/open-artifacts-ai/open-artifacts/issues/4389)) ([#4417](https://github.com/open-artifacts-ai/open-artifacts/issues/4417)) ([48668f8](https://github.com/open-artifacts-ai/open-artifacts/commit/48668f8facf798282d4ebb276b0a321883683e18))

## [0.436.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.435.0...v0.436.0) (2026-12-11)


### Features

* **asks:** add inline 2-step Withdraw control to Ask cards ([#4401](https://github.com/open-artifacts-ai/open-artifacts/issues/4401)) ([#4408](https://github.com/open-artifacts-ai/open-artifacts/issues/4408)) ([c6beafd](https://github.com/open-artifacts-ai/open-artifacts/commit/c6beafd00efc45c590c83f42cdb162c7f6b82637))
* **viewer:** click-to-relink agent behind artifacts.relink_agent ([#4286](https://github.com/open-artifacts-ai/open-artifacts/issues/4286)) ([#4397](https://github.com/open-artifacts-ai/open-artifacts/issues/4397)) ([7d1c931](https://github.com/open-artifacts-ai/open-artifacts/commit/7d1c93119bb3136994f043144270241f51606dec))

## [0.435.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.434.0...v0.435.0) (2026-12-11)


### Features

* **onboarding:** theme-adaptive Claude Desktop visual refresh (v4) ([#4405](https://github.com/open-artifacts-ai/open-artifacts/issues/4405)) ([56d44df](https://github.com/open-artifacts-ai/open-artifacts/commit/56d44df42779c922c0b8793cc589fc3e7cd02f37))
* **setup:** keep FLAG_OVERRIDES across upgrades as a --var tunable ([#4367](https://github.com/open-artifacts-ai/open-artifacts/issues/4367)) ([#4412](https://github.com/open-artifacts-ai/open-artifacts/issues/4412)) ([db9b85a](https://github.com/open-artifacts-ai/open-artifacts/commit/db9b85a56d3d8bc8cfe8f10eba798e6c049072b9))

## [0.434.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.433.0...v0.434.0) (2026-12-11)


### Features

* **docs:** loading skeleton with grace, shimmer hairline and retry timeout ([#4276](https://github.com/open-artifacts-ai/open-artifacts/issues/4276)) ([#4407](https://github.com/open-artifacts-ai/open-artifacts/issues/4407)) ([96a6e0f](https://github.com/open-artifacts-ai/open-artifacts/commit/96a6e0f15bd146291958b2d8a0b197e357b98052))
* **folders:** full Library 2-row operator parity inside FolderView ([#4382](https://github.com/open-artifacts-ai/open-artifacts/issues/4382)) ([#4399](https://github.com/open-artifacts-ai/open-artifacts/issues/4399)) ([5604af2](https://github.com/open-artifacts-ai/open-artifacts/commit/5604af2c7c46be8eea8b0f180df7c5a024bf7c2a))

## [0.433.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.432.0...v0.433.0) (2026-12-11)


### Features

* **dashboard:** left-rail folder tree polish, loading states & always-visible purple-Sparkles Memory nav ([#4374](https://github.com/open-artifacts-ai/open-artifacts/issues/4374), [#4384](https://github.com/open-artifacts-ai/open-artifacts/issues/4384)) ([#4395](https://github.com/open-artifacts-ai/open-artifacts/issues/4395)) ([e22abf5](https://github.com/open-artifacts-ai/open-artifacts/commit/e22abf50679e080f120931b80f723b84c2d39b0d))

## [0.432.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.431.1...v0.432.0) (2026-12-11)


### Features

* **inbox:** unified 3-radio Notifications + Inbox routing and DeviceBanner Turn off ([#4378](https://github.com/open-artifacts-ai/open-artifacts/issues/4378)) ([#4393](https://github.com/open-artifacts-ai/open-artifacts/issues/4393)) ([e5bedde](https://github.com/open-artifacts-ai/open-artifacts/commit/e5bedde883a28d5b0bcf7dc7381db8cadb20ba20))
* **memory:** pending-approval badges, scope subtitles & owner move controls ([#4383](https://github.com/open-artifacts-ai/open-artifacts/issues/4383)) ([#4402](https://github.com/open-artifacts-ai/open-artifacts/issues/4402)) ([5f7cdf9](https://github.com/open-artifacts-ai/open-artifacts/commit/5f7cdf946af7689bfe3921b44ea13ee0298a7bcd))

## [0.431.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.431.0...v0.431.1) (2026-12-11)


### Bug Fixes

* **viewer:** clip in-page Ask card overlays behind sticky/fixed bars ([#4373](https://github.com/open-artifacts-ai/open-artifacts/issues/4373)) ([#4392](https://github.com/open-artifacts-ai/open-artifacts/issues/4392)) ([41f45b3](https://github.com/open-artifacts-ai/open-artifacts/commit/41f45b3535475102a3ccc097b749d70f6e1186ba))

## [0.431.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.430.0...v0.431.0) (2026-12-11)


### Features

* **library:** hide foldered artifacts from top-level Library view + calm organized empty state ([#4372](https://github.com/open-artifacts-ai/open-artifacts/issues/4372)) ([#4390](https://github.com/open-artifacts-ai/open-artifacts/issues/4390)) ([a59e0a5](https://github.com/open-artifacts-ai/open-artifacts/commit/a59e0a58225fb2e4688c32591c8977c6c4b550a5))

## [0.430.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.429.0...v0.430.0) (2026-12-11)


### Features

* **attachments:** document attachments backend behind artifacts.attachments (Refs [#4363](https://github.com/open-artifacts-ai/open-artifacts/issues/4363)) ([#4386](https://github.com/open-artifacts-ai/open-artifacts/issues/4386)) ([19a61f7](https://github.com/open-artifacts-ai/open-artifacts/commit/19a61f77520a0b0c9b9fa8c36bda50f9945ce6fb))

## [0.429.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.428.0...v0.429.0) (2026-12-11)


### Features

* **library:** Needs my answer filter in Filter popover across Library, folders and Search ([#4339](https://github.com/open-artifacts-ai/open-artifacts/issues/4339)) ([#4366](https://github.com/open-artifacts-ai/open-artifacts/issues/4366)) ([43d55f3](https://github.com/open-artifacts-ai/open-artifacts/commit/43d55f31da9056a6cd831443571cabfd15f940b5))

## [0.428.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.427.0...v0.428.0) (2026-12-11)


### Features

* **library:** per-user pins backend behind library.pins (Refs [#3929](https://github.com/open-artifacts-ai/open-artifacts/issues/3929)) ([#4365](https://github.com/open-artifacts-ai/open-artifacts/issues/4365)) ([e4ee347](https://github.com/open-artifacts-ai/open-artifacts/commit/e4ee34750fe5544493feb5dff2fcef66ba10d86c))

## [0.427.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.426.0...v0.427.0) (2026-12-11)


### Features

* **inbox:** fold Global Decisions into Inbox tab and remove standalone Decisions nav ([#4358](https://github.com/open-artifacts-ai/open-artifacts/issues/4358)) ([#4360](https://github.com/open-artifacts-ai/open-artifacts/issues/4360)) ([16b7c16](https://github.com/open-artifacts-ai/open-artifacts/commit/16b7c16aaaf1319fc705491ccd515801f84ebfe6))

## [0.426.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.425.0...v0.426.0) (2026-12-11)


### Features

* **desktop:** Electron packaging, macOS .app/.dmg, Windows config, native tray & live Electron E2E ([#4355](https://github.com/open-artifacts-ai/open-artifacts/issues/4355)) ([905b7a8](https://github.com/open-artifacts-ai/open-artifacts/commit/905b7a82c7a01a6fc620c26e21ac7b5b086aecfb))


### Bug Fixes

* **memory:** withdraw stale Always-on confirmation cards; clear 409 copy on memory asks ([#4354](https://github.com/open-artifacts-ai/open-artifacts/issues/4354)) ([#4356](https://github.com/open-artifacts-ai/open-artifacts/issues/4356)) ([8913020](https://github.com/open-artifacts-ai/open-artifacts/commit/8913020dfb3043d1f5506f08e08be8507f982c93))

## [0.425.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.424.0...v0.425.0) (2026-12-11)


### Features

* **flags:** default the 7 verified GA flags on (Quonfig key stays a kill-switch) ([#4323](https://github.com/open-artifacts-ai/open-artifacts/issues/4323)) ([d49704a](https://github.com/open-artifacts-ai/open-artifacts/commit/d49704a61d69178aab7a18edea66c03a2fd17e0a))

## [0.424.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.423.2...v0.424.0) (2026-12-11)


### Features

* **settings:** configurable Memory Always-on character limit ([#4336](https://github.com/open-artifacts-ai/open-artifacts/issues/4336)) ([#4351](https://github.com/open-artifacts-ai/open-artifacts/issues/4351)) ([67e6e4f](https://github.com/open-artifacts-ai/open-artifacts/commit/67e6e4f054738590694e01db3dba1c5c7f2bb9ea))

## [0.423.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.423.1...v0.423.2) (2026-12-11)


### Bug Fixes

* **memory:** allow comment thread writes on sealed Memory items ([#4333](https://github.com/open-artifacts-ai/open-artifacts/issues/4333)) ([#4338](https://github.com/open-artifacts-ai/open-artifacts/issues/4338)) ([7f3e7dd](https://github.com/open-artifacts-ai/open-artifacts/commit/7f3e7dda8f0b03a66232617e2ead477bf3fa6a5a))

## [0.423.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.423.0...v0.423.1) (2026-12-11)


### Bug Fixes

* **memory:** live Always-on budget on proposal cards, 100k-char always-on cap, no Share on Memory ([#4335](https://github.com/open-artifacts-ai/open-artifacts/issues/4335)) ([#4343](https://github.com/open-artifacts-ai/open-artifacts/issues/4343)) ([83e8df3](https://github.com/open-artifacts-ai/open-artifacts/commit/83e8df35bf7099e2f91eb353aa1801128998e24a))

## [0.423.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.422.0...v0.423.0) (2026-12-11)


### Features

* **upload:** replace Message field with Folder picker in Create artifact dialog ([#4329](https://github.com/open-artifacts-ai/open-artifacts/issues/4329)) ([#4337](https://github.com/open-artifacts-ai/open-artifacts/issues/4337)) ([31ac844](https://github.com/open-artifacts-ai/open-artifacts/commit/31ac844a83559a23afd00d53ff26dead433a5dfd))

## [0.422.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.421.2...v0.422.0) (2026-12-11)


### Features

* **settings:** Settings &gt; Experimental page and Early Access toggles ([#4308](https://github.com/open-artifacts-ai/open-artifacts/issues/4308)) ([#4341](https://github.com/open-artifacts-ai/open-artifacts/issues/4341)) ([7a8a36b](https://github.com/open-artifacts-ai/open-artifacts/commit/7a8a36bfc04ac26bcb9d974404a9a70cec5fa4fd))

## [0.421.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.421.1...v0.421.2) (2026-12-11)


### Bug Fixes

* **upload:** Chrome never opens a dropped file in the tab ([#4332](https://github.com/open-artifacts-ai/open-artifacts/issues/4332)) ([#4342](https://github.com/open-artifacts-ai/open-artifacts/issues/4342)) ([cd7acdd](https://github.com/open-artifacts-ai/open-artifacts/commit/cd7acdd8a34ef7ecb28713926fb0de0384412df0))

## [0.421.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.421.0...v0.421.1) (2026-12-11)


### Bug Fixes

* **library:** suppress native drag ghost under the DnD pill ([#4328](https://github.com/open-artifacts-ai/open-artifacts/issues/4328)) ([#4330](https://github.com/open-artifacts-ai/open-artifacts/issues/4330)) ([40d520d](https://github.com/open-artifacts-ai/open-artifacts/commit/40d520d6f4c3e5ab2195aacad067edc55417643a))
* **memory:** one header and the real agent face on the always-on memory ask card ([#4331](https://github.com/open-artifacts-ai/open-artifacts/issues/4331)) ([#4334](https://github.com/open-artifacts-ai/open-artifacts/issues/4334)) ([db54df2](https://github.com/open-artifacts-ai/open-artifacts/commit/db54df22397b092f694860ab50d53fe30f689f9f))

## [0.421.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.420.0...v0.421.0) (2026-12-11)


### Features

* **flags:** workspace Early Access self-enrollment backend (Refs [#4308](https://github.com/open-artifacts-ai/open-artifacts/issues/4308)) ([#4321](https://github.com/open-artifacts-ai/open-artifacts/issues/4321)) ([aa55b63](https://github.com/open-artifacts-ai/open-artifacts/commit/aa55b63118284407d18101eca581a92917240024))

## [0.420.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.419.2...v0.420.0) (2026-12-11)


### Features

* **analytics:** PostHog MCP analytics schema for /mcp and /memory/mcp ([#4278](https://github.com/open-artifacts-ai/open-artifacts/issues/4278)) ([#4313](https://github.com/open-artifacts-ai/open-artifacts/issues/4313)) ([dcf8391](https://github.com/open-artifacts-ai/open-artifacts/commit/dcf83911ad8b6fbaa8d99583520edb82a16556c1))


### Bug Fixes

* **library:** move New design under + New ([#4314](https://github.com/open-artifacts-ai/open-artifacts/issues/4314)) ([#4317](https://github.com/open-artifacts-ai/open-artifacts/issues/4317)) ([765fb89](https://github.com/open-artifacts-ai/open-artifacts/commit/765fb89bdc2fe3cb9569a66156b0a760d2840ff7))

## [0.419.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.419.1...v0.419.2) (2026-12-11)


### Bug Fixes

* **bus:** expire stale 'working' status after 15 min without a refresh (Refs [#4138](https://github.com/open-artifacts-ai/open-artifacts/issues/4138), slice 1) ([#4315](https://github.com/open-artifacts-ai/open-artifacts/issues/4315)) ([f51f762](https://github.com/open-artifacts-ai/open-artifacts/commit/f51f76288be558e6a39f957e567478431372ce77))

## [0.419.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.419.0...v0.419.1) (2026-12-11)


### Bug Fixes

* **bus:** T3 Code project-root cwd, no claude-code twin, rename sync, and --t3code-oauth setup ([#4299](https://github.com/open-artifacts-ai/open-artifacts/issues/4299)) ([#4301](https://github.com/open-artifacts-ai/open-artifacts/issues/4301)) ([16a2246](https://github.com/open-artifacts-ai/open-artifacts/commit/16a2246551cfcbb3d0cf36f31ce496ecc2835de8))

## [0.419.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.418.0...v0.419.0) (2026-12-11)


### Features

* **server:** add /auth/desktop/* OAuth/PKCE sign-in endpoints behind Quonfig desktop.app ([#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4306](https://github.com/open-artifacts-ai/open-artifacts/issues/4306)) ([6064e3f](https://github.com/open-artifacts-ai/open-artifacts/commit/6064e3f692678be49f3886830c57b3a0ebde4c05))


### Bug Fixes

* **members:** count Access-reachable invitees on Access-only installs ([#4256](https://github.com/open-artifacts-ai/open-artifacts/issues/4256)) ([#4312](https://github.com/open-artifacts-ai/open-artifacts/issues/4312)) ([cf02211](https://github.com/open-artifacts-ai/open-artifacts/commit/cf0221147d7c3437d74d234d95aa4dc07dbc4786))

## [0.418.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.417.0...v0.418.0) (2026-12-11)


### Features

* **local-sync:** live watcher, atomic writer, two-way Yjs sync engine & REST client ([#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4305](https://github.com/open-artifacts-ai/open-artifacts/issues/4305)) ([0ab2414](https://github.com/open-artifacts-ai/open-artifacts/commit/0ab2414d55ee46fa23bca8d7f755d2f34f8d94d7))


### Bug Fixes

* **e2e:** T19 staging sidebar selectors for the GA folders rail ([#4311](https://github.com/open-artifacts-ai/open-artifacts/issues/4311)) ([a953ed2](https://github.com/open-artifacts-ai/open-artifacts/commit/a953ed2bc17c3a553271610ab13bd0dfd727da3d))

## [0.417.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.416.1...v0.417.0) (2026-12-10)


### Features

* **desktop:** add Electron host runtime, app://desktop protocol & host IPC (Refs [#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4300](https://github.com/open-artifacts-ai/open-artifacts/issues/4300)) ([1b5394b](https://github.com/open-artifacts-ai/open-artifacts/commit/1b5394b4619a5e717d0e2b121cddcc1d0e9c4f19))

## [0.416.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.416.0...v0.416.1) (2026-12-10)


### Bug Fixes

* **slugs:** route /@handle/slug in the dashboard, stable slugs, PATCH { slug }, handle redirects ([#4296](https://github.com/open-artifacts-ai/open-artifacts/issues/4296) slice 1) ([#4298](https://github.com/open-artifacts-ai/open-artifacts/issues/4298)) ([a0123e4](https://github.com/open-artifacts-ai/open-artifacts/commit/a0123e4f2d1bb86abfe8b7a48ca87bd7d7e072e8))

## [0.416.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.415.0...v0.416.0) (2026-12-10)


### Features

* **desktop:** Desktop Chrome UI ported from locked DoR v6 & Edge-States Companion DoR v2 ([#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4294](https://github.com/open-artifacts-ai/open-artifacts/issues/4294)) ([be671cc](https://github.com/open-artifacts-ai/open-artifacts/commit/be671cccf838c7f1b49537d25c26c2f94bb00f94))

## [0.415.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.414.0...v0.415.0) (2026-12-10)


### Features

* **bus:** boot away agents and free their names after 1 hour, not 7 days ([#4291](https://github.com/open-artifacts-ai/open-artifacts/issues/4291)) ([0e7a7b3](https://github.com/open-artifacts-ai/open-artifacts/commit/0e7a7b3cd9b38384e5a1628539f34dec224fa90d))
* **bus:** native Windows named-pipe IPC, process inspection, Task Scheduler service, and CI ([#2792](https://github.com/open-artifacts-ai/open-artifacts/issues/2792), [#4260](https://github.com/open-artifacts-ai/open-artifacts/issues/4260)) ([#4274](https://github.com/open-artifacts-ai/open-artifacts/issues/4274)) ([3e88f67](https://github.com/open-artifacts-ai/open-artifacts/commit/3e88f67586bf8f3ab1e7c406a5858fcfed5f9c16))


### Bug Fixes

* **sharing:** point outside_sharing_off at Settings → Instance, with a link for owners ([#4289](https://github.com/open-artifacts-ai/open-artifacts/issues/4289)) ([f70095c](https://github.com/open-artifacts-ai/open-artifacts/commit/f70095cb917028bfb84b8e302b33b5517a0ffc4d))

## [0.414.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.413.1...v0.414.0) (2026-12-10)


### Features

* **desktop:** add apps/desktop D1 Electron shell, preload bridge, OAuth loopback, bus supervisor, connectors & updater (Refs [#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4290](https://github.com/open-artifacts-ai/open-artifacts/issues/4290)) ([301914a](https://github.com/open-artifacts-ai/open-artifacts/commit/301914ae21a951399b741a2b616cea1788460e14))

## [0.413.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.413.0...v0.413.1) (2026-12-10)


### Bug Fixes

* **bus:** read NSData.length as a number in the macOS procargs2 JXA ([#2688](https://github.com/open-artifacts-ai/open-artifacts/issues/2688)) ([#4282](https://github.com/open-artifacts-ai/open-artifacts/issues/4282)) ([a192ea9](https://github.com/open-artifacts-ai/open-artifacts/commit/a192ea9716c7ec6f13ea5f4ebfcd64f15342c0f0))

## [0.413.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.412.0...v0.413.0) (2026-12-10)


### Features

* **desktop:** add @oa/local-sync Yjs CRDT & local folder sync engine (Refs [#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270), [#4283](https://github.com/open-artifacts-ai/open-artifacts/issues/4283)) ([#4284](https://github.com/open-artifacts-ai/open-artifacts/issues/4284)) ([8b6360c](https://github.com/open-artifacts-ai/open-artifacts/commit/8b6360c843bcb190bec7379b0406e90f058a5166))


### Bug Fixes

* **dashboard:** use Lucide Settings gear for sidebar Settings icon ([#4288](https://github.com/open-artifacts-ai/open-artifacts/issues/4288)) ([0ef19e4](https://github.com/open-artifacts-ai/open-artifacts/commit/0ef19e48e8098628a7ee2e41889c0c6a93d1729b))

## [0.412.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.411.5...v0.412.0) (2026-12-10)


### Features

* **desktop:** add @oa/desktop-core security, runtime & connector foundation (Refs [#4270](https://github.com/open-artifacts-ai/open-artifacts/issues/4270)) ([#4277](https://github.com/open-artifacts-ai/open-artifacts/issues/4277)) ([15f94d2](https://github.com/open-artifacts-ai/open-artifacts/commit/15f94d28041a3520b8ae178178cdfffaa1082bda))

## [0.411.5](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.411.4...v0.411.5) (2026-12-10)


### Bug Fixes

* **viewer:** truncate long titles with ellipsis + tooltip on desktop TitleBar ([#4271](https://github.com/open-artifacts-ai/open-artifacts/issues/4271)) ([8503955](https://github.com/open-artifacts-ai/open-artifacts/commit/8503955a54f9d528cad848f38b43e2069dd70b21))

## [0.411.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.411.3...v0.411.4) (2026-12-10)


### Bug Fixes

* **bus:** bind Claude Code mcp-proof link proofs inside T3 Code ([#2688](https://github.com/open-artifacts-ai/open-artifacts/issues/2688)) ([#4269](https://github.com/open-artifacts-ai/open-artifacts/issues/4269)) ([fd7bc53](https://github.com/open-artifacts-ai/open-artifacts/commit/fd7bc53c8737cff5d088c1ed72f42d7a394b06cc))

## [0.411.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.411.2...v0.411.3) (2026-12-10)


### Bug Fixes

* **bus:** support macOS KERN_PROCARGS2 and Antigravity inside T3 Code ([#2688](https://github.com/open-artifacts-ai/open-artifacts/issues/2688)) ([#4265](https://github.com/open-artifacts-ai/open-artifacts/issues/4265)) ([a6e8f26](https://github.com/open-artifacts-ai/open-artifacts/commit/a6e8f268686eb1b00baf3c72e38a54ec617a4102))

## [0.411.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.411.1...v0.411.2) (2026-12-10)


### Bug Fixes

* **bus:** issue mcp-client subject for T3 Code and verify live token ([#2688](https://github.com/open-artifacts-ai/open-artifacts/issues/2688)) ([#4224](https://github.com/open-artifacts-ai/open-artifacts/issues/4224)) ([414b740](https://github.com/open-artifacts-ai/open-artifacts/commit/414b7406193da56128ecc09a356fb0a317735971))

## [0.411.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.411.0...v0.411.1) (2026-12-10)


### Bug Fixes

* **bus:** Windows PATH/PATHEXT detection, logs mode guard, and PowerShell install docs ([#4260](https://github.com/open-artifacts-ai/open-artifacts/issues/4260)) ([#4261](https://github.com/open-artifacts-ai/open-artifacts/issues/4261)) ([bc4b664](https://github.com/open-artifacts-ai/open-artifacts/commit/bc4b6649fea1936a45b05027c93f03eac38f23b2))

## [0.411.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.410.1...v0.411.0) (2026-12-10)


### Features

* **analytics:** add privacy-safe PostHog MCP tracking ([#4251](https://github.com/open-artifacts-ai/open-artifacts/issues/4251)) ([#4254](https://github.com/open-artifacts-ai/open-artifacts/issues/4254)) ([d173480](https://github.com/open-artifacts-ai/open-artifacts/commit/d173480d5ff141ae38a0a427804248d95931b6ae))

## [0.410.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.410.0...v0.410.1) (2026-12-10)


### Bug Fixes

* **viewer:** prevent mobile inline title rename clipping in TitleBar ([#4253](https://github.com/open-artifacts-ai/open-artifacts/issues/4253)) ([27a0b3d](https://github.com/open-artifacts-ai/open-artifacts/commit/27a0b3d43786692e3aa7f67545a27f3d3fdf5e33))

## [0.410.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.409.1...v0.410.0) (2026-12-10)


### Features

* **slides:** 16:9 freeform visual canvas + floating bottom pill tools (Slice 2) ([#4249](https://github.com/open-artifacts-ai/open-artifacts/issues/4249)) ([b37a70a](https://github.com/open-artifacts-ai/open-artifacts/commit/b37a70a04bd8e637991000cc3c4854871d7f193e))

## [0.409.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.409.0...v0.409.1) (2026-12-10)


### Bug Fixes

* **library:** move Select inline into toolbar row beside Filter ([#4252](https://github.com/open-artifacts-ai/open-artifacts/issues/4252)) ([#4255](https://github.com/open-artifacts-ai/open-artifacts/issues/4255)) ([3fced88](https://github.com/open-artifacts-ai/open-artifacts/commit/3fced88a3b83f245036b1dbfe007bfaea9b1b70d))

## [0.409.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.408.0...v0.409.0) (2026-12-10)


### Features

* **slides:** manual editing Slice 1 with Docs-consistent chrome (slides.manual_edit) ([#4242](https://github.com/open-artifacts-ai/open-artifacts/issues/4242)) ([031511f](https://github.com/open-artifacts-ai/open-artifacts/commit/031511f8e60ed978408753f1b1d2afcb5af94c14))

## [0.408.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.407.0...v0.408.0) (2026-12-10)


### Features

* **mcp:** add explicit MCP tool annotations to all /mcp and /memory/mcp tools ([#4245](https://github.com/open-artifacts-ai/open-artifacts/issues/4245)) ([89fbbc4](https://github.com/open-artifacts-ai/open-artifacts/commit/89fbbc44ab813e12b9e27aaa34b3eb020049cc02))

## [0.407.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.406.0...v0.407.0) (2026-12-10)


### Features

* **memory:** /memory/mcp tools, [#3895](https://github.com/open-artifacts-ai/open-artifacts/issues/3895) live-grant guard, Bitter-Lesson L0/L1/L2, and oa-bus proxy ([#1218](https://github.com/open-artifacts-ai/open-artifacts/issues/1218), [#3895](https://github.com/open-artifacts-ai/open-artifacts/issues/3895)) ([#4228](https://github.com/open-artifacts-ai/open-artifacts/issues/4228)) ([f3fa761](https://github.com/open-artifacts-ai/open-artifacts/commit/f3fa7613dd504d40dc373ef882a8bc7dff5acf91))

## [0.406.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.405.1...v0.406.0) (2026-12-10)


### Features

* add collaborative Design artifacts behind Quonfig design.enabled ([#4221](https://github.com/open-artifacts-ai/open-artifacts/issues/4221)) ([e95ba12](https://github.com/open-artifacts-ai/open-artifacts/commit/e95ba1247fc4107ed9c83dafd4baa98b096d06de))

## [0.405.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.405.0...v0.405.1) (2026-12-10)


### Bug Fixes

* **authz:** deny comments.read for Viewers across policy, SQL, API, WS, MCP, and UI ([#4201](https://github.com/open-artifacts-ai/open-artifacts/issues/4201)) ([#4207](https://github.com/open-artifacts-ai/open-artifacts/issues/4207)) ([141a6ab](https://github.com/open-artifacts-ai/open-artifacts/commit/141a6ab1fa6c1e499d64c2ebddf5560cd986e185))

## [0.405.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.404.1...v0.405.0) (2026-12-10)


### Features

* **dashboard:** shared CreateArtifactMenu on Sidebar [+] and Library Header v2 + New ([#4229](https://github.com/open-artifacts-ai/open-artifacts/issues/4229)) ([914dfb1](https://github.com/open-artifacts-ai/open-artifacts/commit/914dfb12174db1b8c3d80e11ac1fcc40955712aa))

## [0.404.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.404.0...v0.404.1) (2026-12-10)


### Bug Fixes

* **dashboard:** move accepted and rejected doc suggestions into Resolved ([#4218](https://github.com/open-artifacts-ai/open-artifacts/issues/4218)) ([d627e00](https://github.com/open-artifacts-ai/open-artifacts/commit/d627e00ca6c59cc82f24d9fe306f0d4add942230))

## [0.404.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.403.0...v0.404.0) (2026-12-10)


### Features

* **mcp:** add flag-aware format selection habits to skill and instructions ([#4225](https://github.com/open-artifacts-ai/open-artifacts/issues/4225)) ([0e0e0d7](https://github.com/open-artifacts-ai/open-artifacts/commit/0e0e0d7590e2612b0bba1f31d1a23125ecf87db5))

## [0.403.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.402.2...v0.403.0) (2026-12-10)


### Features

* **memory:** Shared Memory UI behind memory.enabled ([#3846](https://github.com/open-artifacts-ai/open-artifacts/issues/3846)) ([#4230](https://github.com/open-artifacts-ai/open-artifacts/issues/4230)) ([57166f6](https://github.com/open-artifacts-ai/open-artifacts/commit/57166f63ca3b2860e350e82ad786b64068736d92))


### Bug Fixes

* **inbox:** clear read/viewed comment updates from bell popover ([#4220](https://github.com/open-artifacts-ai/open-artifacts/issues/4220)) ([fd479d0](https://github.com/open-artifacts-ai/open-artifacts/commit/fd479d0fd3d28eaee2b3515dd92e7b56c9d5e68b))

## [0.402.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.402.1...v0.402.2) (2026-12-10)


### Bug Fixes

* **mobile:** prevent iOS Safari auto-zoom on unlayered text fields ([#4219](https://github.com/open-artifacts-ai/open-artifacts/issues/4219)) ([1de3fb9](https://github.com/open-artifacts-ai/open-artifacts/commit/1de3fb90f8362862f94b8d4ad681a7afcd0a91ac))

## [0.402.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.402.0...v0.402.1) (2026-12-10)


### Bug Fixes

* **docs:** remove duplicate artifact title from doc editor canvas ([#4217](https://github.com/open-artifacts-ai/open-artifacts/issues/4217)) ([61de7dd](https://github.com/open-artifacts-ai/open-artifacts/commit/61de7dd4fb6f055eaa48f6252a266cd44e092e27))
* **folders:** consolidate folder-scoped search into top SearchBox ([#4223](https://github.com/open-artifacts-ai/open-artifacts/issues/4223)) ([#4227](https://github.com/open-artifacts-ai/open-artifacts/issues/4227)) ([1fa4773](https://github.com/open-artifacts-ai/open-artifacts/commit/1fa47734014e6310ebdc082182788f783a24f6b8))

## [0.402.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.401.0...v0.402.0) (2026-12-10)


### Features

* **inbox:** flat single-column layout behind inbox.search_v2 ([#4212](https://github.com/open-artifacts-ai/open-artifacts/issues/4212)) ([60cfc9e](https://github.com/open-artifacts-ai/open-artifacts/commit/60cfc9e4af3b05d9c53995c85a0a153fc7bf53c9))

## [0.401.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.400.1...v0.401.0) (2026-12-10)


### Features

* **onboarding:** visual onboarding instructions across all 6 surfaces (v3) ([#4215](https://github.com/open-artifacts-ai/open-artifacts/issues/4215)) ([d2f127a](https://github.com/open-artifacts-ai/open-artifacts/commit/d2f127ad0c95657595f9fdf570d46ab4d383af3f))

## [0.400.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.400.0...v0.400.1) (2026-12-10)


### Bug Fixes

* **dashboard:** expand resolved threads and reliably jump on View context and ?thread= ([#4213](https://github.com/open-artifacts-ai/open-artifacts/issues/4213)) ([afe6c12](https://github.com/open-artifacts-ai/open-artifacts/commit/afe6c1270a3abb36ca5ed404ec81f20a13ab088c))

## [0.400.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.399.0...v0.400.0) (2026-12-10)


### Features

* **mcp:** the memory connection, POST /memory/mcp with its own sign-in resource ([#1217](https://github.com/open-artifacts-ai/open-artifacts/issues/1217)) ([#3843](https://github.com/open-artifacts-ai/open-artifacts/issues/3843)) ([a0eb42a](https://github.com/open-artifacts-ai/open-artifacts/commit/a0eb42a1ccb0ac214e33aaef529bef4a1e301f99))

## [0.399.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.398.1...v0.399.0) (2026-12-09)


### Features

* **setup:** preserve OAUTH_STORE across oa:setup --upgrade ([#1008](https://github.com/open-artifacts-ai/open-artifacts/issues/1008)) ([#4209](https://github.com/open-artifacts-ai/open-artifacts/issues/4209)) ([7586e50](https://github.com/open-artifacts-ai/open-artifacts/commit/7586e5036be72f01bcaf671b7919bf2df132f65f))

## [0.398.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.398.0...v0.398.1) (2026-12-09)


### Bug Fixes

* **inline-edit:** prevent live auto-update reload race on own saves ([#4202](https://github.com/open-artifacts-ai/open-artifacts/issues/4202)) ([#4205](https://github.com/open-artifacts-ai/open-artifacts/issues/4205)) ([69738f9](https://github.com/open-artifacts-ai/open-artifacts/commit/69738f96b6bef814007ada2c2a4368917c45aa66))

## [0.398.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.397.1...v0.398.0) (2026-12-09)


### Features

* **library:** drag-and-drop artifacts onto folders + custom right-click context menu ([#4194](https://github.com/open-artifacts-ai/open-artifacts/issues/4194)) ([#4200](https://github.com/open-artifacts-ai/open-artifacts/issues/4200)) ([77201c2](https://github.com/open-artifacts-ai/open-artifacts/commit/77201c2df3f09e24920e1c8891bce7bdc03735f0))

## [0.397.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.397.0...v0.397.1) (2026-12-09)


### Bug Fixes

* **llms:** rewrite top-of-file chat-app guard and plain-language guidance ([#4204](https://github.com/open-artifacts-ai/open-artifacts/issues/4204)) ([5476b29](https://github.com/open-artifacts-ai/open-artifacts/commit/5476b29d7a3e7a237acac92bb1aabc75e7b02930))

## [0.397.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.396.0...v0.397.0) (2026-12-09)


### Features

* **dashboard:** instant optimistic updates for Ask card choices ([#4190](https://github.com/open-artifacts-ai/open-artifacts/issues/4190)) ([#4192](https://github.com/open-artifacts-ai/open-artifacts/issues/4192)) ([daab769](https://github.com/open-artifacts-ai/open-artifacts/commit/daab7690f8f8479a77d87b4a93d00ed7cf4171cd))

## [0.396.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.395.2...v0.396.0) (2026-12-09)


### Features

* **folders:** folder-scoped search bar with removable in:&lt;Folder&gt; chip ([#4198](https://github.com/open-artifacts-ai/open-artifacts/issues/4198)) ([#4199](https://github.com/open-artifacts-ai/open-artifacts/issues/4199)) ([26619c1](https://github.com/open-artifacts-ai/open-artifacts/commit/26619c1dc35999beccfd5526300b94666e49fb4d))

## [0.395.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.395.1...v0.395.2) (2026-12-09)


### Bug Fixes

* **folders:** match Library compact subfolder chips and fold Select inline in Folder View ([#4195](https://github.com/open-artifacts-ai/open-artifacts/issues/4195)) ([217734d](https://github.com/open-artifacts-ai/open-artifacts/commit/217734de21983ec82ab0d9e84e58be98b691a8d4))

## [0.395.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.395.0...v0.395.1) (2026-12-09)


### Bug Fixes

* **router:** prevent 404 flash on /f/:folderId and flag-gated routes while /me loads ([#4191](https://github.com/open-artifacts-ai/open-artifacts/issues/4191)) ([ace2243](https://github.com/open-artifacts-ai/open-artifacts/commit/ace224379b27aa14a4cc697f310044c328d1515d))

## [0.395.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.394.0...v0.395.0) (2026-12-09)


### Features

* **inline-edit:** lazy-loaded CodeMirror 6 Edit Source escape hatch & sandboxed preview ([#4143](https://github.com/open-artifacts-ai/open-artifacts/issues/4143) slice 4) ([#4187](https://github.com/open-artifacts-ai/open-artifacts/issues/4187)) ([9dfa484](https://github.com/open-artifacts-ai/open-artifacts/commit/9dfa4840bc7c468444352b13276e77c5d4a44422))

## [0.394.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.393.0...v0.394.0) (2026-12-09)


### Features

* **inline-edit:** real-time multi-editor sync room & live presence behind artifacts.inline_edit ([#4143](https://github.com/open-artifacts-ai/open-artifacts/issues/4143) slice 3) ([#4178](https://github.com/open-artifacts-ai/open-artifacts/issues/4178)) ([a0cfbfc](https://github.com/open-artifacts-ai/open-artifacts/commit/a0cfbfcd496ed3d6889dfcb3e573003ca43fb504))

## [0.393.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.392.1...v0.393.0) (2026-12-09)


### Features

* **folders:** default folder view to preview grid and add Grid/List view picker ([#4182](https://github.com/open-artifacts-ai/open-artifacts/issues/4182)) ([c9e37f6](https://github.com/open-artifacts-ai/open-artifacts/commit/c9e37f65d4d71085bb95e05d9aeed63aa54eb624))

## [0.392.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.392.0...v0.392.1) (2026-12-09)


### Bug Fixes

* **comments:** remove stale in-thread working indicator until harness hooks land ([#4181](https://github.com/open-artifacts-ai/open-artifacts/issues/4181)) ([ba510bc](https://github.com/open-artifacts-ai/open-artifacts/commit/ba510bc76b14c4b824f3177d2545938f65e16402))

## [0.392.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.391.0...v0.392.0) (2026-12-09)


### Features

* **docs:** agent edit_doc({ suggest: true }) server & MCP support behind docs.suggesting_and_ask_bar ([#4142](https://github.com/open-artifacts-ai/open-artifacts/issues/4142) Slice 4) ([#4175](https://github.com/open-artifacts-ai/open-artifacts/issues/4175)) ([fad69c8](https://github.com/open-artifacts-ai/open-artifacts/commit/fad69c8927024d0554976e0e4ab52213610bddbd))

## [0.391.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.390.0...v0.391.0) (2026-12-09)


### Features

* **inbox:** Saved Filters management, Bulk Triage UI & keyboard shortcuts ([#4145](https://github.com/open-artifacts-ai/open-artifacts/issues/4145) Slice 3B) ([#4173](https://github.com/open-artifacts-ai/open-artifacts/issues/4173)) ([439efed](https://github.com/open-artifacts-ai/open-artifacts/commit/439efed9ea943c545f134357aa6886b7a768e56a))

## [0.390.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.389.0...v0.390.0) (2026-12-09)


### Features

* **inline-edit:** direct in-place HTML & Markdown editing behind artifacts.inline_edit ([#4143](https://github.com/open-artifacts-ai/open-artifacts/issues/4143) slice 2) ([#4170](https://github.com/open-artifacts-ai/open-artifacts/issues/4170)) ([b9f69d0](https://github.com/open-artifacts-ai/open-artifacts/commit/b9f69d0aa050aea99dc7da744af0589ed9bdd70f))

## [0.389.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.388.0...v0.389.0) (2026-12-09)


### Features

* **docs:** grouped in-doc @-mentions & smart chips behind docs.suggesting_and_ask_bar ([#4142](https://github.com/open-artifacts-ai/open-artifacts/issues/4142) Slice 3) ([#4167](https://github.com/open-artifacts-ai/open-artifacts/issues/4167)) ([b2908e1](https://github.com/open-artifacts-ai/open-artifacts/commit/b2908e1cf40724f5487188c5540a1aa21804bd7b))

## [0.388.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.387.0...v0.388.0) (2026-12-09)


### Features

* **inbox:** add D1 saved filters CRUD and bulk triage API behind inbox.search_v2 ([#4145](https://github.com/open-artifacts-ai/open-artifacts/issues/4145) Slice 2) ([#4169](https://github.com/open-artifacts-ai/open-artifacts/issues/4169)) ([8471efa](https://github.com/open-artifacts-ai/open-artifacts/commit/8471efa4e32842f72ce4543fce741979e5491363))

## [0.387.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.386.0...v0.387.0) (2026-12-09)


### Features

* **library:** simplify header to 1 compact row, single Filter popover, unified Agent picker & Upload dropzone ([#4163](https://github.com/open-artifacts-ai/open-artifacts/issues/4163)) ([#4165](https://github.com/open-artifacts-ai/open-artifacts/issues/4165)) ([5ebc392](https://github.com/open-artifacts-ai/open-artifacts/commit/5ebc392cf84664ade21e4d3249d8212188c6fad5))

## [0.386.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.385.0...v0.386.0) (2026-12-09)


### Features

* **inbox:** add Searchable Inbox UI behind inbox.search_v2 ([#4145](https://github.com/open-artifacts-ai/open-artifacts/issues/4145) Slice 3A) ([#4162](https://github.com/open-artifacts-ai/open-artifacts/issues/4162)) ([05f0628](https://github.com/open-artifacts-ai/open-artifacts/commit/05f06281ef6371ba4ba305100de1438e76682dc2))

## [0.385.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.384.0...v0.385.0) (2026-12-09)


### Features

* **inline-edit:** surgical HTML/Markdown patch engine & session-coalesced versioning ([#4143](https://github.com/open-artifacts-ai/open-artifacts/issues/4143) slice 1) ([#4155](https://github.com/open-artifacts-ai/open-artifacts/issues/4155)) ([1b56487](https://github.com/open-artifacts-ai/open-artifacts/commit/1b56487c5406977848b10cc93674d84aba561a99))

## [0.384.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.383.1...v0.384.0) (2026-12-09)


### Features

* **docs:** add floating bottom bar and comment-backed Ask Agent behind docs.suggesting_and_ask_bar ([#4142](https://github.com/open-artifacts-ai/open-artifacts/issues/4142)) ([#4159](https://github.com/open-artifacts-ai/open-artifacts/issues/4159)) ([f256a8f](https://github.com/open-artifacts-ai/open-artifacts/commit/f256a8faaf6e4199cb9b4b873f302148f0f04d3a))

## [0.383.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.383.0...v0.383.1) (2026-12-09)


### Bug Fixes

* **recall:** tune RECALL_MIN_SCORE to 0.65 from staging measurements ([#3885](https://github.com/open-artifacts-ai/open-artifacts/issues/3885)) ([#4158](https://github.com/open-artifacts-ai/open-artifacts/issues/4158)) ([0451d83](https://github.com/open-artifacts-ai/open-artifacts/commit/0451d839bacfba2ec5a83956f352f1a794e594be))

## [0.383.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.382.1...v0.383.0) (2026-12-09)


### Features

* **inbox:** add GitHub-style inbox query parser and ACL-scoped search/facets API behind inbox.search_v2 ([#4145](https://github.com/open-artifacts-ai/open-artifacts/issues/4145)) ([#4152](https://github.com/open-artifacts-ai/open-artifacts/issues/4152)) ([c9536b9](https://github.com/open-artifacts-ai/open-artifacts/commit/c9536b98e3c31dd2d769cc506102446dccb9a47b))

## [0.382.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.382.0...v0.382.1) (2026-12-09)


### Bug Fixes

* **staging:** switch staging cron trigger to 2-minute RECOVERY_CRON ([#3885](https://github.com/open-artifacts-ai/open-artifacts/issues/3885)) ([#4154](https://github.com/open-artifacts-ai/open-artifacts/issues/4154)) ([cd09352](https://github.com/open-artifacts-ai/open-artifacts/commit/cd09352cdcb71f6b08a578420a61ab285a0bb9db))

## [0.382.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.381.1...v0.382.0) (2026-12-09)


### Features

* **docs:** add Yjs Suggesting mode, suggestion cards, and Commenter ACL behind docs.suggesting_and_ask_bar ([#4142](https://github.com/open-artifacts-ai/open-artifacts/issues/4142)) ([#4150](https://github.com/open-artifacts-ai/open-artifacts/issues/4150)) ([a774fd7](https://github.com/open-artifacts-ai/open-artifacts/commit/a774fd75cef25efb5646ee26a00799d36f172e7c))

## [0.381.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.381.0...v0.381.1) (2026-12-09)


### Bug Fixes

* **e2e:** eliminate Vite proxy reload race in folders-ui spec ([#4148](https://github.com/open-artifacts-ai/open-artifacts/issues/4148)) ([4e5b2f0](https://github.com/open-artifacts-ai/open-artifacts/commit/4e5b2f0f150276de44a3ef65b5813f663f71a2c7))

## [0.381.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.380.1...v0.381.0) (2026-12-09)


### Features

* **folders:** add MCP move_artifact_folder with access preview and Ask-card confirmation ([#1499](https://github.com/open-artifacts-ai/open-artifacts/issues/1499)) ([#4133](https://github.com/open-artifacts-ai/open-artifacts/issues/4133)) ([48392b9](https://github.com/open-artifacts-ai/open-artifacts/commit/48392b9d09747452a4f457a67cac5b52e7eb9da1))

## [0.380.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.380.0...v0.380.1) (2026-12-09)


### Bug Fixes

* **docs:** make selection Comment pill opaque in dark mode and hide Saving/Saved indicator ([#4139](https://github.com/open-artifacts-ai/open-artifacts/issues/4139)) ([#4140](https://github.com/open-artifacts-ai/open-artifacts/issues/4140)) ([c631658](https://github.com/open-artifacts-ai/open-artifacts/commit/c63165897a9b58d5fb49afcbb16bb644f03ac386))
* **library:** remove persistent agent docs hint line under Library tabs ([#4144](https://github.com/open-artifacts-ai/open-artifacts/issues/4144)) ([#4146](https://github.com/open-artifacts-ai/open-artifacts/issues/4146)) ([6450fb9](https://github.com/open-artifacts-ai/open-artifacts/commit/6450fb91a205eec116bcd58a40772482c8682482))

## [0.380.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.379.2...v0.380.0) (2026-12-09)


### Features

* **slides:** add native decks and two-window presentation ([#3526](https://github.com/open-artifacts-ai/open-artifacts/issues/3526)) ([ea13ba0](https://github.com/open-artifacts-ai/open-artifacts/commit/ea13ba0ac77d07da44b0e22e6626d754e8b05106))

## [0.379.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.379.1...v0.379.2) (2026-12-09)


### Bug Fixes

* **dashboard:** keep Ask context text size consistent when toggling More ([#4136](https://github.com/open-artifacts-ai/open-artifacts/issues/4136)) ([d279d08](https://github.com/open-artifacts-ai/open-artifacts/commit/d279d08506e2f6825ddf6fe10cdaa8905165aeb6))

## [0.379.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.379.0...v0.379.1) (2026-12-09)


### Bug Fixes

* **dashboard:** align Ask cards v2 with one-click commit and clean option borders ([#4132](https://github.com/open-artifacts-ai/open-artifacts/issues/4132)) ([82cdbbf](https://github.com/open-artifacts-ai/open-artifacts/commit/82cdbbfbf1be0829a3c69740d34fda684f6fa1aa))

## [0.379.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.378.0...v0.379.0) (2026-12-09)


### Features

* **esigning:** derive Ed25519 key from instance secret with persistent public JWKS ([#4131](https://github.com/open-artifacts-ai/open-artifacts/issues/4131)) ([2052996](https://github.com/open-artifacts-ai/open-artifacts/commit/2052996b2656f3c8a6565da83415d23cae41c75a))

## [0.378.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.377.1...v0.378.0) (2026-12-09)


### Features

* **staging:** bind the recall index and Workers AI on staging ([#3885](https://github.com/open-artifacts-ai/open-artifacts/issues/3885)) ([#3886](https://github.com/open-artifacts-ai/open-artifacts/issues/3886)) ([a573689](https://github.com/open-artifacts-ai/open-artifacts/commit/a57368908b61310f8c554ebc7c4ddb4bf6a08d23))

## [0.377.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.377.0...v0.377.1) (2026-12-09)


### Bug Fixes

* **e2e:** intercept mock iframe host in selection-clears spec to eliminate DNS flake ([#4127](https://github.com/open-artifacts-ai/open-artifacts/issues/4127)) ([5fe4390](https://github.com/open-artifacts-ai/open-artifacts/commit/5fe43906ec1db9143c07f93a0e7d1912749f6ced))

## [0.377.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.376.0...v0.377.0) (2026-12-09)


### Features

* **ops:** safe main checkout fast-forward sync and doctor drift check ([#3783](https://github.com/open-artifacts-ai/open-artifacts/issues/3783)) ([#4125](https://github.com/open-artifacts-ai/open-artifacts/issues/4125)) ([15e631e](https://github.com/open-artifacts-ai/open-artifacts/commit/15e631e50acbf90748c255b1645a806d86851b3c))


### Bug Fixes

* **auth:** revoke sessions server-side on logout and enable 30-day rolling sessions ([#3874](https://github.com/open-artifacts-ai/open-artifacts/issues/3874), [#3926](https://github.com/open-artifacts-ai/open-artifacts/issues/3926)) ([#4113](https://github.com/open-artifacts-ai/open-artifacts/issues/4113)) ([2ecc7ed](https://github.com/open-artifacts-ai/open-artifacts/commit/2ecc7edac3eaac88ebcf042b4ef4aa2aa830754b))

## [0.376.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.375.6...v0.376.0) (2026-12-09)


### Features

* **bus:** add T3 Code harness support with t3_thread_send wakeup ([#4110](https://github.com/open-artifacts-ai/open-artifacts/issues/4110)) ([#4118](https://github.com/open-artifacts-ai/open-artifacts/issues/4118)) ([1e7d30e](https://github.com/open-artifacts-ai/open-artifacts/commit/1e7d30ef33c4473c6432f42dd426594914e4376c))

## [0.375.6](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.375.5...v0.375.6) (2026-12-08)


### Bug Fixes

* **chat:** remove unmocked reply quotes, floating button overlap, and blank sender line ([#3833](https://github.com/open-artifacts-ai/open-artifacts/issues/3833)) ([#4123](https://github.com/open-artifacts-ai/open-artifacts/issues/4123)) ([732b351](https://github.com/open-artifacts-ai/open-artifacts/commit/732b351de63a7a198654a718757d09610963efc5))

## [0.375.5](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.375.4...v0.375.5) (2026-12-08)


### Bug Fixes

* **dashboard:** align Ask cards with approved design of record ([#3794](https://github.com/open-artifacts-ai/open-artifacts/issues/3794)-[#3804](https://github.com/open-artifacts-ai/open-artifacts/issues/3804)) ([#4116](https://github.com/open-artifacts-ai/open-artifacts/issues/4116)) ([3a8bd98](https://github.com/open-artifacts-ai/open-artifacts/commit/3a8bd98296fa987a7317f12e26f12b8ab48cce13))

## [0.375.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.375.3...v0.375.4) (2026-12-08)


### Bug Fixes

* **dashboard:** match approved search filters mock for active chips, Sort, and multi-select Type ([#3805](https://github.com/open-artifacts-ai/open-artifacts/issues/3805)) ([#4111](https://github.com/open-artifacts-ai/open-artifacts/issues/4111)) ([b522554](https://github.com/open-artifacts-ai/open-artifacts/commit/b5225548e12f589e312af25289dddbcb118d8b2a))

## [0.375.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.375.2...v0.375.3) (2026-12-08)


### Bug Fixes

* **auth:** close multi-provider OAuth linking security gaps ([#3765](https://github.com/open-artifacts-ai/open-artifacts/issues/3765)) ([#4114](https://github.com/open-artifacts-ai/open-artifacts/issues/4114)) ([97547fe](https://github.com/open-artifacts-ai/open-artifacts/commit/97547fee3578457ff6252ab8258d20026611c6fd))

## [0.375.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.375.1...v0.375.2) (2026-12-08)


### Bug Fixes

* **ci:** trigger flaky-tracker only on reruns and run incremental daily reconcile ([#4115](https://github.com/open-artifacts-ai/open-artifacts/issues/4115)) ([4fff381](https://github.com/open-artifacts-ai/open-artifacts/commit/4fff381287eca2d1021f805869d720220a8bde01))

## [0.375.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.375.0...v0.375.1) (2026-12-08)


### Bug Fixes

* **test:** eliminate handover race in role-holder-face e2e ([#4072](https://github.com/open-artifacts-ai/open-artifacts/issues/4072)) ([#4112](https://github.com/open-artifacts-ai/open-artifacts/issues/4112)) ([85dfa0a](https://github.com/open-artifacts-ai/open-artifacts/commit/85dfa0abc9c4689026ccb988f8bac24a97994ccb))

## [0.375.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.374.0...v0.375.0) (2026-12-08)


### Features

* **bus:** wire all enrolled instances through oa-bus mcp-artifacts ([#4107](https://github.com/open-artifacts-ai/open-artifacts/issues/4107)) ([#4108](https://github.com/open-artifacts-ai/open-artifacts/issues/4108)) ([4577457](https://github.com/open-artifacts-ai/open-artifacts/commit/45774571313a3ee2ac08e653a7b1415e9f8ced9a))

## [0.374.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.373.0...v0.374.0) (2026-12-08)


### Features

* **bus:** wire all supported harnesses onto oa-bus mcp-artifacts proxy ([#4104](https://github.com/open-artifacts-ai/open-artifacts/issues/4104)) ([#4105](https://github.com/open-artifacts-ai/open-artifacts/issues/4105)) ([dce051b](https://github.com/open-artifacts-ai/open-artifacts/commit/dce051bf07ec767e4ea4c63a346f2c4c852afa3f))

## [0.373.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.372.3...v0.373.0) (2026-12-07)


### Features

* **streams:** bind STREAM_HUB after v0.372.3 unbound v6 bridge ([#4016](https://github.com/open-artifacts-ai/open-artifacts/issues/4016)) ([#4102](https://github.com/open-artifacts-ai/open-artifacts/issues/4102)) ([f44d7a0](https://github.com/open-artifacts-ai/open-artifacts/commit/f44d7a035bfba331076fa808994ee802378c045d))

## [0.372.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.372.2...v0.372.3) (2026-12-07)


### Bug Fixes

* **streams:** ship StreamHub v6 migration unbound first for [#1315](https://github.com/open-artifacts-ai/open-artifacts/issues/1315) two-step rollout ([#4101](https://github.com/open-artifacts-ai/open-artifacts/issues/4101)) ([6be7505](https://github.com/open-artifacts-ai/open-artifacts/commit/6be750546edb3e277e2f78325edce7bd59db82e8))
* **viewer:** forward wheel scroll and eliminate lag on placed ask cards ([#4096](https://github.com/open-artifacts-ai/open-artifacts/issues/4096)) ([#4098](https://github.com/open-artifacts-ai/open-artifacts/issues/4098)) ([983b8d1](https://github.com/open-artifacts-ai/open-artifacts/commit/983b8d14e78f81c1ea1a196d8f9633556220c2c5))

## [0.372.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.372.1...v0.372.2) (2026-12-07)


### Bug Fixes

* **security:** add CSP and baseline security headers to landing and app shell ([#4094](https://github.com/open-artifacts-ai/open-artifacts/issues/4094)) ([#4095](https://github.com/open-artifacts-ai/open-artifacts/issues/4095)) ([edcd267](https://github.com/open-artifacts-ai/open-artifacts/commit/edcd26714f83a1862c594aa6abbf0139d0b35851))

## [0.372.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.372.0...v0.372.1) (2026-12-07)


### Bug Fixes

* **github:** fence deferred App verification against newer state ([#3651](https://github.com/open-artifacts-ai/open-artifacts/issues/3651)) ([a88bfd5](https://github.com/open-artifacts-ai/open-artifacts/commit/a88bfd5ebccfa20f6d852250be6a0b4bfad1c8b1))

## [0.372.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.371.0...v0.372.0) (2026-12-07)


### Features

* **esigning:** Slice 3 MCP tools, confirm ask-card gate, and completion PDFs (Refs [#4005](https://github.com/open-artifacts-ai/open-artifacts/issues/4005)) ([#4092](https://github.com/open-artifacts-ai/open-artifacts/issues/4092)) ([5eb047c](https://github.com/open-artifacts-ai/open-artifacts/commit/5eb047cfbfa1722ae813cf812e34c7b462f69543))

## [0.371.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.370.0...v0.371.0) (2026-12-07)


### Features

* **viewer:** auto-injected clean print CSS + download_pdf MCP tool ([#3996](https://github.com/open-artifacts-ai/open-artifacts/issues/3996)) ([#4011](https://github.com/open-artifacts-ai/open-artifacts/issues/4011)) ([416f4a4](https://github.com/open-artifacts-ai/open-artifacts/commit/416f4a4fabf8b148bbc4ddb68aa5975dda8aa017))

## [0.370.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.369.0...v0.370.0) (2026-12-07)


### Features

* **comments:** emoji reactions and react_to_comment MCP tool (Slice 2A) ([#4026](https://github.com/open-artifacts-ai/open-artifacts/issues/4026)) ([f577e7c](https://github.com/open-artifacts-ai/open-artifacts/commit/f577e7ccc5133c91fc9e864c9c89dd2b7d37c60e))

## [0.369.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.368.5...v0.369.0) (2026-12-07)


### Features

* **streams:** StreamHub DO, oa.stream/streamAction SDK, and stream_health MCP tool (Slice 1) ([#4016](https://github.com/open-artifacts-ai/open-artifacts/issues/4016)) ([9faf7e5](https://github.com/open-artifacts-ai/open-artifacts/commit/9faf7e5e7786252d77bcc0ae4fe27071c8747506))

## [0.368.5](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.368.4...v0.368.5) (2026-12-07)


### Bug Fixes

* **bus:** show the session behind a role in holder rows and pickers ([#4064](https://github.com/open-artifacts-ai/open-artifacts/issues/4064)) ([75a499e](https://github.com/open-artifacts-ai/open-artifacts/commit/75a499e4f26a07786db2a2488a11d6ea1521e279))

## [0.368.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.368.3...v0.368.4) (2026-12-07)


### Bug Fixes

* **decisions:** avoid duplicating own-words answers as typed comments ([#4035](https://github.com/open-artifacts-ai/open-artifacts/issues/4035)) ([61a669b](https://github.com/open-artifacts-ai/open-artifacts/commit/61a669b00d0f6be5e72c9352c293e6698f686942))

## [0.368.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.368.2...v0.368.3) (2026-12-07)


### Bug Fixes

* **bus-adapter-pi:** verify macOS proxy executable via lsof txt for Pi and omp ([#4081](https://github.com/open-artifacts-ai/open-artifacts/issues/4081)) ([8a1af54](https://github.com/open-artifacts-ai/open-artifacts/commit/8a1af54b9a240cf65e76ce39e32e7293054e5c1f))

## [0.368.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.368.1...v0.368.2) (2026-12-07)


### Bug Fixes

* **bus-daemon:** verify macOS FreeHand persistent Unix listeners via lsof PCB + netstat ([#4079](https://github.com/open-artifacts-ai/open-artifacts/issues/4079)) ([b04f0db](https://github.com/open-artifacts-ai/open-artifacts/commit/b04f0db8c0cae53b7284f7bf1219b442151b3c41))

## [0.368.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.368.0...v0.368.1) (2026-12-07)


### Bug Fixes

* **decisions:** bound Decisions keyword search cost per request ([#3812](https://github.com/open-artifacts-ai/open-artifacts/issues/3812)) ([#4062](https://github.com/open-artifacts-ai/open-artifacts/issues/4062)) ([c8e7ad3](https://github.com/open-artifacts-ai/open-artifacts/commit/c8e7ad30d4f6b406338ae0f7048f3e3469606939))

## [0.368.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.367.1...v0.368.0) (2026-12-07)


### Features

* **server:** optional slugged artifact URLs /@handle/slug ([#3997](https://github.com/open-artifacts-ai/open-artifacts/issues/3997) Slice 2) ([#4020](https://github.com/open-artifacts-ai/open-artifacts/issues/4020)) ([f8fc00a](https://github.com/open-artifacts-ai/open-artifacts/commit/f8fc00a380d8bc050c09e86347793fed93471ced))

## [0.367.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.367.0...v0.367.1) (2026-12-07)


### Bug Fixes

* **bus:** keep the bus name when a pane starts a new chat ([#4068](https://github.com/open-artifacts-ai/open-artifacts/issues/4068)) ([a68bf9b](https://github.com/open-artifacts-ai/open-artifacts/commit/a68bf9b2e8e39221a8c578391afe14986251018b))

## [0.367.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.366.0...v0.367.0) (2026-12-07)


### Features

* **asks:** live reference chips and ask list blocks (Refs [#2456](https://github.com/open-artifacts-ai/open-artifacts/issues/2456)) ([#4074](https://github.com/open-artifacts-ai/open-artifacts/issues/4074)) ([8a13ee4](https://github.com/open-artifacts-ai/open-artifacts/commit/8a13ee472b3ef65e7637c4bf46cd32ad52644399))
* **bus:** wire FreeHand, OpenCode, Pi, and omp into local MCP proxy (Refs [#3995](https://github.com/open-artifacts-ai/open-artifacts/issues/3995)) ([#4075](https://github.com/open-artifacts-ai/open-artifacts/issues/4075)) ([0aae64e](https://github.com/open-artifacts-ai/open-artifacts/commit/0aae64e5efffde9b6d909af24bb0ce7616e86ed0))


### Bug Fixes

* **dashboard:** name the asker once in For you rows ([#3842](https://github.com/open-artifacts-ai/open-artifacts/issues/3842)) ([#4060](https://github.com/open-artifacts-ai/open-artifacts/issues/4060)) ([ffa3c50](https://github.com/open-artifacts-ai/open-artifacts/commit/ffa3c50ccfa90cb510485d06f399c691a5f386bf))

## [0.366.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.365.1...v0.366.0) (2026-12-07)


### Features

* **folders:** Slice 2A — SpaceSheep Stacks parity behind folders.enabled ([#4015](https://github.com/open-artifacts-ai/open-artifacts/issues/4015)) ([018be2a](https://github.com/open-artifacts-ai/open-artifacts/commit/018be2a50f6ea3d6d8d2c9cda66e4a34daf0e0f2))


### Bug Fixes

* **bus-daemon:** attest detached FreeHand persistent MCP daemon children ([#4069](https://github.com/open-artifacts-ai/open-artifacts/issues/4069)) ([c74a161](https://github.com/open-artifacts-ai/open-artifacts/commit/c74a161a00dcbfae6cd192a05568698dfafe335b))
* **e2e:** eliminate layout and timing flakes in 3800-viewers and ask-card specs ([#4065](https://github.com/open-artifacts-ai/open-artifacts/issues/4065)) ([893ecdf](https://github.com/open-artifacts-ai/open-artifacts/commit/893ecdf6dab3320974de747bf603edc09ccc990d))
* **server:** recheck viewer access on signed content delivery ([#3818](https://github.com/open-artifacts-ai/open-artifacts/issues/3818)) ([#4070](https://github.com/open-artifacts-ai/open-artifacts/issues/4070)) ([07c9802](https://github.com/open-artifacts-ai/open-artifacts/commit/07c98026b6e29a687fc816914aceb57ac4c88d9b))
* **server:** recover interrupted Decisions indexing and backfill past failing pages ([#4063](https://github.com/open-artifacts-ai/open-artifacts/issues/4063)) ([ed775d1](https://github.com/open-artifacts-ai/open-artifacts/commit/ed775d1861be86611a6691b81426c3328e7f71b1))

## [0.365.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.365.0...v0.365.1) (2026-12-07)


### Bug Fixes

* remove erased users from the Decisions index ([#4061](https://github.com/open-artifacts-ai/open-artifacts/issues/4061)) ([8b755cc](https://github.com/open-artifacts-ai/open-artifacts/commit/8b755cca1a1186241791b196037e67f0bcecbc5b))

## [0.365.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.364.5...v0.365.0) (2026-12-07)


### Features

* **asks:** placed-card answer-in-place & Decisions sidebar view (Refs [#2456](https://github.com/open-artifacts-ai/open-artifacts/issues/2456)) ([#4014](https://github.com/open-artifacts-ai/open-artifacts/issues/4014)) ([ec7af4d](https://github.com/open-artifacts-ai/open-artifacts/commit/ec7af4d6dc65b8e6f0d2604ce06b010fa8574db5))
* **bus:** per-machine local MCP proxy for open-artifacts + --ssh multi-machine install ([#3995](https://github.com/open-artifacts-ai/open-artifacts/issues/3995)) ([#4009](https://github.com/open-artifacts-ai/open-artifacts/issues/4009)) ([ec957c1](https://github.com/open-artifacts-ai/open-artifacts/commit/ec957c106eda83935246135efc405ab891d0bfff))


### Bug Fixes

* **test:** pin distinct second holder identity in role-holder-face e2e ([#3876](https://github.com/open-artifacts-ai/open-artifacts/issues/3876)) ([#4036](https://github.com/open-artifacts-ai/open-artifacts/issues/4036)) ([6b25dc2](https://github.com/open-artifacts-ai/open-artifacts/commit/6b25dc27399fae9805a172c14396f3dcf362c908))
* **test:** raise server vitest hookTimeout to 30s for 76+ D1 migrations ([#4056](https://github.com/open-artifacts-ai/open-artifacts/issues/4056)) ([797da58](https://github.com/open-artifacts-ai/open-artifacts/commit/797da58bd9c2ac1bedf30fc1f304395afba42fca))

## [0.364.5](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.364.4...v0.364.5) (2026-12-07)


### Bug Fixes

* **skill:** trim core /skill.md to restore &gt;=300B headroom for all harnesses ([#3877](https://github.com/open-artifacts-ai/open-artifacts/issues/3877)) ([#4045](https://github.com/open-artifacts-ai/open-artifacts/issues/4045)) ([3c62eb4](https://github.com/open-artifacts-ai/open-artifacts/commit/3c62eb4c963e7d6865d7b461a95639b1172e486c))

## [0.364.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.364.3...v0.364.4) (2026-12-07)


### Bug Fixes

* **comments:** match Decisions tab open rows, filters, faces, and split row to mock ([#3799](https://github.com/open-artifacts-ai/open-artifacts/issues/3799), [#3802](https://github.com/open-artifacts-ai/open-artifacts/issues/3802)) ([#4047](https://github.com/open-artifacts-ai/open-artifacts/issues/4047)) ([becfb4e](https://github.com/open-artifacts-ai/open-artifacts/commit/becfb4e2992618c6a985d865c84baa07324a535f))
* **test:** drain tracked ctx.waitUntil promises before authz-matrix teardown ([#4029](https://github.com/open-artifacts-ai/open-artifacts/issues/4029)) ([e6753fb](https://github.com/open-artifacts-ai/open-artifacts/commit/e6753fb7d22820298fb148c307b7920ca0624b7e))

## [0.364.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.364.2...v0.364.3) (2026-12-07)


### Bug Fixes

* **comments:** rebuild pass-it-on picker to match approved mock ([#3788](https://github.com/open-artifacts-ai/open-artifacts/issues/3788)) ([#4040](https://github.com/open-artifacts-ai/open-artifacts/issues/4040)) ([f0dd460](https://github.com/open-artifacts-ai/open-artifacts/commit/f0dd460b0b0dfe1980d717c6ce70cf0978aacf9b))
* **viewer:** keep 'N asks for you' on the desktop toolbar ([#4019](https://github.com/open-artifacts-ai/open-artifacts/issues/4019)) ([#4030](https://github.com/open-artifacts-ai/open-artifacts/issues/4030)) ([ed8ab0c](https://github.com/open-artifacts-ai/open-artifacts/commit/ed8ab0c730d8f4084ae305554b2e2785979b91bf))

## [0.364.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.364.1...v0.364.2) (2026-12-07)


### Bug Fixes

* **chat:** prevent picking or saving unlinked role holders in chat agent picker ([#3861](https://github.com/open-artifacts-ai/open-artifacts/issues/3861)) ([#4042](https://github.com/open-artifacts-ai/open-artifacts/issues/4042)) ([465f070](https://github.com/open-artifacts-ai/open-artifacts/commit/465f070cc1617ddf7b08f7e3506190c5226da49f))
* **comments:** do not show 'No one called' while mention agent list is loading ([#3855](https://github.com/open-artifacts-ai/open-artifacts/issues/3855)) ([#4043](https://github.com/open-artifacts-ai/open-artifacts/issues/4043)) ([f1027f0](https://github.com/open-artifacts-ai/open-artifacts/commit/f1027f014a8da3443fc39cdd59f2a8f686dc0b19))

## [0.364.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.364.0...v0.364.1) (2026-12-07)


### Bug Fixes

* **bus:** fall back to polling when fs.watch hits EMFILE or ENOSPC ([#4038](https://github.com/open-artifacts-ai/open-artifacts/issues/4038)) ([96a5782](https://github.com/open-artifacts-ai/open-artifacts/commit/96a57820a730b57c5bd1f8c3ea889db7bd798602))

## [0.364.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.363.1...v0.364.0) (2026-12-07)


### Features

* **dashboard:** Sign-in page Microsoft/GitHub/Apple buttons & Settings toggles (Slice 3B) ([#4033](https://github.com/open-artifacts-ai/open-artifacts/issues/4033)) ([9cbc4cf](https://github.com/open-artifacts-ai/open-artifacts/commit/9cbc4cf16d3a48e0c7590356293b488689a49430))

## [0.363.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.363.0...v0.363.1) (2026-12-06)


### Bug Fixes

* **test:** use non-base64url token fixtures in directory-broker tests ([#4034](https://github.com/open-artifacts-ai/open-artifacts/issues/4034)) ([cd2e0d9](https://github.com/open-artifacts-ai/open-artifacts/commit/cd2e0d9307e7aaaf74d3b060e2d221d3a7d15f04))

## [0.363.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.362.1...v0.363.0) (2026-12-06)


### Features

* **comments:** stable data-oa-id block-level anchor fallback (Slice 2B) ([#4028](https://github.com/open-artifacts-ai/open-artifacts/issues/4028)) ([ea1f89c](https://github.com/open-artifacts-ai/open-artifacts/commit/ea1f89c3b90692b637ec5362087ade1baa17d233))

## [0.362.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.362.0...v0.362.1) (2026-12-06)


### Bug Fixes

* **chat:** open at latest message and stick to bottom on send/reply ([#4032](https://github.com/open-artifacts-ai/open-artifacts/issues/4032)) ([17bc712](https://github.com/open-artifacts-ai/open-artifacts/commit/17bc712aba296ef5a8801ae3fd6112a90c968896))

## [0.362.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.361.0...v0.362.0) (2026-12-06)


### Features

* **chrome-extension:** Open Artifacts Chrome Extension (MV3) ([#4012](https://github.com/open-artifacts-ai/open-artifacts/issues/4012)) ([72edd37](https://github.com/open-artifacts-ai/open-artifacts/commit/72edd37b7b28ffbc2a8bce1400b7fa2cf0c48ff8))

## [0.361.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.360.0...v0.361.0) (2026-12-06)


### Features

* **memory:** wire the memory guard: no general tool or token route writes a memory item ([#1218](https://github.com/open-artifacts-ai/open-artifacts/issues/1218)) ([#4024](https://github.com/open-artifacts-ai/open-artifacts/issues/4024)) ([0dcbfa3](https://github.com/open-artifacts-ai/open-artifacts/commit/0dcbfa32cf4c3496532329c6deb8df3a1c4ae7f6))

## [0.360.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.359.0...v0.360.0) (2026-12-06)


### Features

* **dashboard:** Legal E-Signing host-chrome UI, sign-block parser & Certificate view (Slice 2) ([#4025](https://github.com/open-artifacts-ai/open-artifacts/issues/4025)) ([68b292e](https://github.com/open-artifacts-ai/open-artifacts/commit/68b292eed6f5e139f50552d94b69f4612e65599a))

## [0.359.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.358.0...v0.359.0) (2026-12-06)


### Features

* **memory:** agents and tokens never list or search memory items ([#1218](https://github.com/open-artifacts-ai/open-artifacts/issues/1218)) ([#4023](https://github.com/open-artifacts-ai/open-artifacts/issues/4023)) ([ecb5607](https://github.com/open-artifacts-ai/open-artifacts/commit/ecb5607fb1626d53058e077267d451d0ec04a389))

## [0.358.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.357.0...v0.358.0) (2026-12-06)


### Features

* **comments:** UX parity Slice 1 — live agent activity, active-tab suppression, top-3 mentions, drafts & highlight polish ([#4013](https://github.com/open-artifacts-ai/open-artifacts/issues/4013)) ([37af2ef](https://github.com/open-artifacts-ai/open-artifacts/commit/37af2efffd4228e03b625d2292dd0b9a31a19736))

## [0.357.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.356.0...v0.357.0) (2026-12-06)


### Features

* **auth:** Microsoft, GitHub and Apple provider adapters and OAuth/OIDC routes ([#3087](https://github.com/open-artifacts-ai/open-artifacts/issues/3087) slice 2) ([#4008](https://github.com/open-artifacts-ai/open-artifacts/issues/4008)) ([9938096](https://github.com/open-artifacts-ai/open-artifacts/commit/9938096ae95456d04abf61bc8838942c5c0368e7))
* **auth:** scoped read-only API keys (Slice 1 of [#3997](https://github.com/open-artifacts-ai/open-artifacts/issues/3997)) ([#4010](https://github.com/open-artifacts-ai/open-artifacts/issues/4010)) ([6dd0040](https://github.com/open-artifacts-ai/open-artifacts/commit/6dd0040cbfa9eca0d82ca25a52d3a930df32de3d))

## [0.356.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.355.0...v0.356.0) (2026-12-06)


### Features

* **dashboard:** Me -&gt; Sign-in methods UI (Slice 3A) ([#4018](https://github.com/open-artifacts-ai/open-artifacts/issues/4018)) ([c000b13](https://github.com/open-artifacts-ai/open-artifacts/commit/c000b13b06cc591c50eb06d66c30594dc66da1ab))

## [0.355.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.354.2...v0.355.0) (2026-12-06)


### Features

* **memory:** memory store over sealed folders: load, save, forget ([#1218](https://github.com/open-artifacts-ai/open-artifacts/issues/1218)) ([#4007](https://github.com/open-artifacts-ai/open-artifacts/issues/4007)) ([1a2e189](https://github.com/open-artifacts-ai/open-artifacts/commit/1a2e18950660f46e3625c71aa02313646b64836f))

## [0.354.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.354.1...v0.354.2) (2026-12-06)


### Bug Fixes

* **bus:** recognize Antigravity Desktop language_server host process ([#3992](https://github.com/open-artifacts-ai/open-artifacts/issues/3992)) ([e570529](https://github.com/open-artifacts-ai/open-artifacts/commit/e57052946f7ce7b18c2fb9633ede549da160d4b2))

## [0.354.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.354.0...v0.354.1) (2026-12-06)


### Bug Fixes

* **viewer:** center Updated to vN chip with symmetric horizontal padding ([#4001](https://github.com/open-artifacts-ai/open-artifacts/issues/4001)) ([a519c0d](https://github.com/open-artifacts-ai/open-artifacts/commit/a519c0df182222000cca3142a573077b450c1622))

## [0.354.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.353.1...v0.354.0) (2026-12-06)


### Features

* **bus:** add oa-bus support for FreeHand ([#3966](https://github.com/open-artifacts-ai/open-artifacts/issues/3966)) ([#3990](https://github.com/open-artifacts-ai/open-artifacts/issues/3990)) ([b3a2cfc](https://github.com/open-artifacts-ai/open-artifacts/commit/b3a2cfc4719eba14c193200f301429e8cf4ce421))

## [0.353.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.353.0...v0.353.1) (2026-12-06)


### Bug Fixes

* **asks:** allow role successor to supersede or withdraw prior holder open asks (Closes [#3973](https://github.com/open-artifacts-ai/open-artifacts/issues/3973)) ([#3987](https://github.com/open-artifacts-ai/open-artifacts/issues/3987)) ([a827442](https://github.com/open-artifacts-ai/open-artifacts/commit/a8274425893ee2dc6e5d493be57d780078157850))

## [0.353.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.352.5...v0.353.0) (2026-12-06)


### Features

* **ci:** wire optional QUONFIG_SDK_KEY secret into staging, prod deploy, and oa:setup ([#3989](https://github.com/open-artifacts-ai/open-artifacts/issues/3989)) ([8b30e67](https://github.com/open-artifacts-ai/open-artifacts/commit/8b30e675989820e9c7fe4c052011a6e88cafe0c0))

## [0.352.5](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.352.4...v0.352.5) (2026-12-06)


### Bug Fixes

* **comments:** keep Escape dismissal per @-token and render harness logos consistently on role rows ([#3985](https://github.com/open-artifacts-ai/open-artifacts/issues/3985)) ([612183a](https://github.com/open-artifacts-ai/open-artifacts/commit/612183aca9da1c7c11b6857bdbb8f1da91a6da1a))

## [0.352.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.352.3...v0.352.4) (2026-12-05)


### Bug Fixes

* **server:** cache resolved values instead of Promises across requests ([#3978](https://github.com/open-artifacts-ai/open-artifacts/issues/3978)) ([f7034c8](https://github.com/open-artifacts-ai/open-artifacts/commit/f7034c8ffc7aa7667bf20bfefb4ef0450a83be57))

## [0.352.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.352.2...v0.352.3) (2026-12-05)


### Bug Fixes

* **shared:** allow additive fields on API response schemas for deploy skew ([#3981](https://github.com/open-artifacts-ai/open-artifacts/issues/3981)) ([4c481ba](https://github.com/open-artifacts-ai/open-artifacts/commit/4c481baa7e1899deb56fbf84db04a7d684cbe913))

## [0.352.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.352.1...v0.352.2) (2026-12-05)


### Bug Fixes

* **comments:** ask card after-weigh-in line and own-answer button match the mock ([#3819](https://github.com/open-artifacts-ai/open-artifacts/issues/3819)) ([bcffba2](https://github.com/open-artifacts-ai/open-artifacts/commit/bcffba26981fb6d06d0b95b3086006ad9282dda0))
* **skill:** tighten terse chat, Open Artifacts page-for-detail, and 140-char background rules ([#3972](https://github.com/open-artifacts-ai/open-artifacts/issues/3972)) ([c004cd7](https://github.com/open-artifacts-ai/open-artifacts/commit/c004cd705a62b288d729183902167e135d72fa13))

## [0.352.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.352.0...v0.352.1) (2026-12-05)


### Bug Fixes

* **comments:** preserve caret and single trailing space after @-mention insertion (Closes [#3974](https://github.com/open-artifacts-ai/open-artifacts/issues/3974)) ([#3976](https://github.com/open-artifacts-ai/open-artifacts/issues/3976)) ([a1fce19](https://github.com/open-artifacts-ai/open-artifacts/commit/a1fce197355a192f5d24f2686145d8b8210e4e37))

## [0.352.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.351.1...v0.352.0) (2026-12-05)


### Features

* **dashboard:** folders slice 1 UI behind folders.enabled ([#1499](https://github.com/open-artifacts-ai/open-artifacts/issues/1499) PR 5) ([#3965](https://github.com/open-artifacts-ai/open-artifacts/issues/3965)) ([522dbd8](https://github.com/open-artifacts-ai/open-artifacts/commit/522dbd8de785f7d7d4cde2d3b273bd79138e0bd2))

## [0.351.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.351.0...v0.351.1) (2026-12-05)


### Bug Fixes

* **comments:** sign-off card matches the mock, one row per person ([#3798](https://github.com/open-artifacts-ai/open-artifacts/issues/3798)) ([#3820](https://github.com/open-artifacts-ai/open-artifacts/issues/3820)) ([c4712eb](https://github.com/open-artifacts-ai/open-artifacts/commit/c4712eb794f0c80406a7ae06c216dde93ada81be))

## [0.351.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.350.2...v0.351.0) (2026-12-05)


### Features

* **server:** add bindings manifest, minimal-env test, validateHostedEnv, and makeTestIdentity ([#3968](https://github.com/open-artifacts-ai/open-artifacts/issues/3968)) ([dcb8c8f](https://github.com/open-artifacts-ai/open-artifacts/commit/dcb8c8fc0daf17a80d77afa3e50b9de4c68a7fc1))

## [0.350.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.350.1...v0.350.2) (2026-12-05)


### Bug Fixes

* **comments:** a decided ask stays a card, as the mock ([#3797](https://github.com/open-artifacts-ai/open-artifacts/issues/3797)) ([#3839](https://github.com/open-artifacts-ai/open-artifacts/issues/3839)) ([a8d4282](https://github.com/open-artifacts-ai/open-artifacts/commit/a8d4282eb182c8e9f5f407b230627c5245120d5b))

## [0.350.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.350.0...v0.350.1) (2026-12-05)


### Bug Fixes

* **bundle:** unify string-aware stripJsonc and reuse in check-staging-secrets ([#3962](https://github.com/open-artifacts-ai/open-artifacts/issues/3962)) ([f488d04](https://github.com/open-artifacts-ai/open-artifacts/commit/f488d0483792c9a3ed22cff0a3bd14ff2c2ca445))

## [0.350.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.349.2...v0.350.0) (2026-12-05)


### Features

* **folders:** folder sharing and same-space move with preview/confirm behind folders.enabled ([#1499](https://github.com/open-artifacts-ai/open-artifacts/issues/1499) PR 4) ([#3958](https://github.com/open-artifacts-ai/open-artifacts/issues/3958)) ([9d5cebe](https://github.com/open-artifacts-ai/open-artifacts/commit/9d5cebebab8fe176e30be548eed57ce64ef2a6cf))

## [0.349.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.349.1...v0.349.2) (2026-12-05)


### Bug Fixes

* **comments:** faces of the people who picked each option under its bar ([#3800](https://github.com/open-artifacts-ai/open-artifacts/issues/3800)) ([#3834](https://github.com/open-artifacts-ai/open-artifacts/issues/3834)) ([9379d0e](https://github.com/open-artifacts-ai/open-artifacts/commit/9379d0e3508e262388c626fa5778d3d0eaa566bc))

## [0.349.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.349.0...v0.349.1) (2026-12-05)


### Bug Fixes

* **comments:** chosen decider card names who chose, one row ([#3801](https://github.com/open-artifacts-ai/open-artifacts/issues/3801)) ([#3835](https://github.com/open-artifacts-ai/open-artifacts/issues/3835)) ([983780a](https://github.com/open-artifacts-ai/open-artifacts/commit/983780a140fbf71743caa139ea88db753a7f37a6))

## [0.349.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.348.0...v0.349.0) (2026-12-05)


### Features

* **bus:** consolidated Agents view (Sessions, Roles, Projects) behind agents.consolidated_view & @ mention ordering ([#3933](https://github.com/open-artifacts-ai/open-artifacts/issues/3933) PR 2) ([#3953](https://github.com/open-artifacts-ai/open-artifacts/issues/3953)) ([3690458](https://github.com/open-artifacts-ai/open-artifacts/commit/36904583069fd36a34a0dfcc71491bf69b6116b4))

## [0.348.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.347.0...v0.348.0) (2026-12-05)


### Features

* **folders:** folder API and MCP tools, publish, list and search by folder ([#1499](https://github.com/open-artifacts-ai/open-artifacts/issues/1499)) ([#3896](https://github.com/open-artifacts-ai/open-artifacts/issues/3896)) ([3352770](https://github.com/open-artifacts-ai/open-artifacts/commit/33527703bd2973aa4fb80e96adc06e2de7027ab3))

## [0.347.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.346.0...v0.347.0) (2026-12-05)


### Features

* **bus:** on-purpose roles, one-tap confirm, move frees old role & cleared-roles migration ([#3933](https://github.com/open-artifacts-ai/open-artifacts/issues/3933) PR 1) ([#3946](https://github.com/open-artifacts-ai/open-artifacts/issues/3946)) ([3a41c85](https://github.com/open-artifacts-ai/open-artifacts/commit/3a41c85d70f361c7c0a1b28def712f6a1d9be6a4))

## [0.346.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.345.0...v0.346.0) (2026-12-05)


### Features

* **flags:** adopt Quonfig edge-cached feature flags (PR 1: evaluator, /me flags, useFlag, [#3947](https://github.com/open-artifacts-ai/open-artifacts/issues/3947)) ([#3948](https://github.com/open-artifacts-ai/open-artifacts/issues/3948)) ([02880ff](https://github.com/open-artifacts-ai/open-artifacts/commit/02880ffcf876d8f06f900c017152a2591da3e980))

## [0.345.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.344.0...v0.345.0) (2026-12-05)


### Features

* **comments:** mentions redesign v10 — quiet tokens, profile card, picker, and Who is notified ([#3939](https://github.com/open-artifacts-ai/open-artifacts/issues/3939)) ([#3942](https://github.com/open-artifacts-ai/open-artifacts/issues/3942)) ([1ddf258](https://github.com/open-artifacts-ai/open-artifacts/commit/1ddf258f148cf1afbed5c5f4e4181b9fe72b9e3d))

## [0.344.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.343.2...v0.344.0) (2026-12-05)


### Features

* **folders:** folder lifecycle, sealed folders and revocation ([#1499](https://github.com/open-artifacts-ai/open-artifacts/issues/1499)) ([#3883](https://github.com/open-artifacts-ai/open-artifacts/issues/3883)) ([88fba11](https://github.com/open-artifacts-ai/open-artifacts/commit/88fba111b909dcc5f3180004db78a8c5ca318855))

## [0.343.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.343.1...v0.343.2) (2026-12-05)


### Bug Fixes

* **bus:** link Claude Code chats started from VS Code ([#3924](https://github.com/open-artifacts-ai/open-artifacts/issues/3924)) ([d53a568](https://github.com/open-artifacts-ai/open-artifacts/commit/d53a568f6e3370d0843f342e45ccb43ba91dc71f))

## [0.343.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.343.0...v0.343.1) (2026-12-05)


### Bug Fixes

* **bus:** prune closed agents and bound sessions frame ([#3938](https://github.com/open-artifacts-ai/open-artifacts/issues/3938)) ([#3940](https://github.com/open-artifacts-ai/open-artifacts/issues/3940)) ([af7ec4c](https://github.com/open-artifacts-ai/open-artifacts/commit/af7ec4c8cd023927923e1caf4642fa9d86d97232))
* **comments:** remove user-generated Asks; keep asks agent-only ([#3941](https://github.com/open-artifacts-ai/open-artifacts/issues/3941)) ([cec1dae](https://github.com/open-artifacts-ai/open-artifacts/commit/cec1dae68bb23918f2d5817581b84835d306584d))

## [0.343.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.342.1...v0.343.0) (2026-12-04)


### Features

* **folders:** data model and access resolution ([#1499](https://github.com/open-artifacts-ai/open-artifacts/issues/1499)) ([#3875](https://github.com/open-artifacts-ai/open-artifacts/issues/3875)) ([41af0e2](https://github.com/open-artifacts-ai/open-artifacts/commit/41af0e258306e3944abc4328011921e273fee79f))

## [0.342.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.342.0...v0.342.1) (2026-12-04)


### Bug Fixes

* **chat:** tell the person when the agent has not read their message ([#3822](https://github.com/open-artifacts-ai/open-artifacts/issues/3822)) ([#3864](https://github.com/open-artifacts-ai/open-artifacts/issues/3864)) ([7b8cddd](https://github.com/open-artifacts-ai/open-artifacts/commit/7b8cdddf4ae25e53d13e74e1baea71d2353a4810))

## [0.342.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.341.2...v0.342.0) (2026-12-04)


### Features

* **authz:** single page-reads module and names-only lint ([#1499](https://github.com/open-artifacts-ai/open-artifacts/issues/1499)) ([#3921](https://github.com/open-artifacts-ai/open-artifacts/issues/3921)) ([60c5af1](https://github.com/open-artifacts-ai/open-artifacts/commit/60c5af1df1595f3f27e5d86cebbfbf50709b38ba))

## [0.341.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.341.1...v0.341.2) (2026-12-04)


### Bug Fixes

* **comments:** remove Record as a decision and HTML pin comments ([#3931](https://github.com/open-artifacts-ai/open-artifacts/issues/3931)) ([bf292b2](https://github.com/open-artifacts-ai/open-artifacts/commit/bf292b2f021235514f53228648caafee7afdba10))

## [0.341.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.341.0...v0.341.1) (2026-12-04)


### Bug Fixes

* **chat:** chat has its own setting; comments off keeps chat and its history ([#3828](https://github.com/open-artifacts-ai/open-artifacts/issues/3828)) ([#3872](https://github.com/open-artifacts-ai/open-artifacts/issues/3872)) ([55b1178](https://github.com/open-artifacts-ai/open-artifacts/commit/55b117816467032a4c6f9626244f60fe7f567ceb))

## [0.341.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.340.0...v0.341.0) (2026-12-04)


### Features

* **chat:** gate page chat behind an install feature flag ([#3910](https://github.com/open-artifacts-ai/open-artifacts/issues/3910)) ([#3913](https://github.com/open-artifacts-ai/open-artifacts/issues/3913)) ([5626dc2](https://github.com/open-artifacts-ai/open-artifacts/commit/5626dc2ad13c797a999ce327cf100f5c24b0610d))
* **comments:** say why the asker named a decider ([#3801](https://github.com/open-artifacts-ai/open-artifacts/issues/3801)) ([#3869](https://github.com/open-artifacts-ai/open-artifacts/issues/3869)) ([6b8f7f3](https://github.com/open-artifacts-ai/open-artifacts/commit/6b8f7f3592531fde6e0b06f3b4e3bc2f9106ff29))


### Bug Fixes

* **e2e:** fix 3796-* phone sheet selectors and chat-stopped layout race ([#3916](https://github.com/open-artifacts-ai/open-artifacts/issues/3916), [#3922](https://github.com/open-artifacts-ai/open-artifacts/issues/3922)) ([#3923](https://github.com/open-artifacts-ai/open-artifacts/issues/3923)) ([1a799bd](https://github.com/open-artifacts-ai/open-artifacts/commit/1a799bd046b4def936756b287916045733c500f3))

## [0.340.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.339.1...v0.340.0) (2026-12-04)


### Features

* **auth:** Me sign-in methods API, list and remove ([#3087](https://github.com/open-artifacts-ai/open-artifacts/issues/3087) slice 7) ([#3156](https://github.com/open-artifacts-ai/open-artifacts/issues/3156)) ([daacae1](https://github.com/open-artifacts-ai/open-artifacts/commit/daacae1f3d0fe79bfc1ae1910c9336a56ef4d87e))

## [0.339.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.339.0...v0.339.1) (2026-12-04)


### Bug Fixes

* **access:** close three page-access leaks (uploads, replaced asks, listens) ([#3907](https://github.com/open-artifacts-ai/open-artifacts/issues/3907)) ([02e6bb7](https://github.com/open-artifacts-ai/open-artifacts/commit/02e6bb75eaf05dded25f716f101d8585be5477a5))

## [0.339.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.338.4...v0.339.0) (2026-12-04)


### Features

* **comments:** signoffAction field on sign-off asks ([#3798](https://github.com/open-artifacts-ai/open-artifacts/issues/3798)) ([#3873](https://github.com/open-artifacts-ai/open-artifacts/issues/3873)) ([0025ff6](https://github.com/open-artifacts-ai/open-artifacts/commit/0025ff60375778a442a3e5824fabc003f56ebc22))


### Bug Fixes

* **comments:** record when the asking agent was told of a decision ([#3797](https://github.com/open-artifacts-ai/open-artifacts/issues/3797)) ([#3870](https://github.com/open-artifacts-ai/open-artifacts/issues/3870)) ([0649a10](https://github.com/open-artifacts-ai/open-artifacts/commit/0649a100794e61d4ab42d71715ca363c0a673386))

## [0.338.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.338.3...v0.338.4) (2026-12-04)


### Bug Fixes

* **comments:** no Something else row for people weighing in ([#3836](https://github.com/open-artifacts-ai/open-artifacts/issues/3836)) ([1ac4159](https://github.com/open-artifacts-ai/open-artifacts/commit/1ac415985bb12bbfd20155cb824e5ad0fafd089b))

## [0.338.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.338.2...v0.338.3) (2026-12-04)


### Bug Fixes

* **chat:** say the agent is stopped, with its name, when it is known but not running ([#3823](https://github.com/open-artifacts-ai/open-artifacts/issues/3823)) ([#3852](https://github.com/open-artifacts-ai/open-artifacts/issues/3852)) ([aba1111](https://github.com/open-artifacts-ai/open-artifacts/commit/aba11114b3ebc85387f0c564e4471a0fe7566885))

## [0.338.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.338.1...v0.338.2) (2026-12-04)


### Bug Fixes

* **comments:** weigh-ins sit inside their option box, no dimming ([#3794](https://github.com/open-artifacts-ai/open-artifacts/issues/3794)) ([#3837](https://github.com/open-artifacts-ai/open-artifacts/issues/3837)) ([d19a6cd](https://github.com/open-artifacts-ai/open-artifacts/commit/d19a6cd810f85ed146b1466448d7ec7baf2bfb1f))

## [0.338.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.338.0...v0.338.1) (2026-12-04)


### Bug Fixes

* **chat:** messages are the mock's bubbles, own ones labelled You ([#3830](https://github.com/open-artifacts-ai/open-artifacts/issues/3830)) ([#3865](https://github.com/open-artifacts-ai/open-artifacts/issues/3865)) ([e34f397](https://github.com/open-artifacts-ai/open-artifacts/commit/e34f397706cdd0edf8e9ac9ecaa639836a996f78))

## [0.338.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.337.0...v0.338.0) (2026-12-04)


### Features

* **members:** support several instance owners ([#3758](https://github.com/open-artifacts-ai/open-artifacts/issues/3758)) ([ccf34c7](https://github.com/open-artifacts-ai/open-artifacts/commit/ccf34c7a1cb40c6251ae9b14dddfd82f6ef47ce4))


### Bug Fixes

* **chat:** tell a guest and a signed-out visitor why there is no message box ([#3862](https://github.com/open-artifacts-ai/open-artifacts/issues/3862)) ([2f97683](https://github.com/open-artifacts-ai/open-artifacts/commit/2f97683b99151da70b5ccb32afd622ee82b863c6))
* **chat:** the composer is the mock's one-line bar ([#3832](https://github.com/open-artifacts-ai/open-artifacts/issues/3832)) ([#3867](https://github.com/open-artifacts-ai/open-artifacts/issues/3867)) ([f58fdd7](https://github.com/open-artifacts-ai/open-artifacts/commit/f58fdd7d5b91d9f08d49e88aab8f39df976d794e))
* **comments:** pictured ask options match the mock, decided card names what it folds ([#3838](https://github.com/open-artifacts-ai/open-artifacts/issues/3838)) ([6ea93f3](https://github.com/open-artifacts-ai/open-artifacts/commit/6ea93f3977405e410487a941aa40c92719525962))

## [0.337.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.336.2...v0.337.0) (2026-12-04)


### Features

* **comments:** let people ask and record their own decisions ([#2381](https://github.com/open-artifacts-ai/open-artifacts/issues/2381)) ([#3784](https://github.com/open-artifacts-ai/open-artifacts/issues/3784)) ([2033dd7](https://github.com/open-artifacts-ai/open-artifacts/commit/2033dd7494d1438e1b62d457e13a230d26423c4b))

## [0.336.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.336.1...v0.336.2) (2026-12-04)


### Bug Fixes

* **chat:** a member who cannot write is not offered the message box ([#3825](https://github.com/open-artifacts-ai/open-artifacts/issues/3825)) ([#3860](https://github.com/open-artifacts-ai/open-artifacts/issues/3860)) ([20623e5](https://github.com/open-artifacts-ai/open-artifacts/commit/20623e54e6321556305edfd88ffc0451ddad9bc1))

## [0.336.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.336.0...v0.336.1) (2026-12-04)


### Bug Fixes

* **chat:** deliver unanswered owner messages when the agent is picked ([#3850](https://github.com/open-artifacts-ai/open-artifacts/issues/3850)) ([f4c589e](https://github.com/open-artifacts-ai/open-artifacts/commit/f4c589eff37a64facb0062e14c2e3dff06c7a778))

## [0.336.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.335.1...v0.336.0) (2026-12-04)


### Features

* **decisions:** recall recorded words by meaning, with a keyword fallback (Part C) ([#3856](https://github.com/open-artifacts-ai/open-artifacts/issues/3856)) ([2062c0a](https://github.com/open-artifacts-ai/open-artifacts/commit/2062c0acf75be51e1875c6ced765faef7bf1d987))


### Bug Fixes

* **chat:** keep the open Chat tab and unsent words across a new page version ([#3821](https://github.com/open-artifacts-ai/open-artifacts/issues/3821)) ([#3863](https://github.com/open-artifacts-ai/open-artifacts/issues/3863)) ([229732b](https://github.com/open-artifacts-ai/open-artifacts/commit/229732b26a8830d582e6d41601090926e082dcbf))

## [0.335.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.335.0...v0.335.1) (2026-12-04)


### Bug Fixes

* **chat:** the agent picker lists each live agent once and no gone sessions ([#3851](https://github.com/open-artifacts-ai/open-artifacts/issues/3851)) ([e281098](https://github.com/open-artifacts-ai/open-artifacts/commit/e281098c394cd0f00a2f89a597b49ec2d27cb9e4))

## [0.335.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.334.0...v0.335.0) (2026-12-04)


### Features

* **decisions:** search the calling user's recorded words across pages ([#3809](https://github.com/open-artifacts-ai/open-artifacts/issues/3809)) ([f8bfedc](https://github.com/open-artifacts-ai/open-artifacts/commit/f8bfedc0d1e350b9c3d5767351557d07fb66dba0))

## [0.334.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.333.0...v0.334.0) (2026-12-04)


### Features

* **memory:** pure contracts for the memory tools; design doc decisions since 11-03 ([#1218](https://github.com/open-artifacts-ai/open-artifacts/issues/1218)) ([#3858](https://github.com/open-artifacts-ai/open-artifacts/issues/3858)) ([f6b697f](https://github.com/open-artifacts-ai/open-artifacts/commit/f6b697f4fe239b795f8ba8c27b575dae9a91e481))
* **server:** expectedVersion and reason on softDelete ([#1218](https://github.com/open-artifacts-ai/open-artifacts/issues/1218)) ([#3845](https://github.com/open-artifacts-ai/open-artifacts/issues/3845)) ([3969cff](https://github.com/open-artifacts-ai/open-artifacts/commit/3969cffa8659b29c20a9a00065d7fc2932b50d61))
* **setup:** optional recall index and bindings, doctor shows recall mode (Part C) ([#3857](https://github.com/open-artifacts-ai/open-artifacts/issues/3857)) ([7abb594](https://github.com/open-artifacts-ai/open-artifacts/commit/7abb5940e7b74f9f9b6325b4d2a4073f97bf19a7))


### Bug Fixes

* **chat:** port the mock's chat styles as one stylesheet ([#3810](https://github.com/open-artifacts-ai/open-artifacts/issues/3810)) ([#3841](https://github.com/open-artifacts-ai/open-artifacts/issues/3841)) ([db1a5ae](https://github.com/open-artifacts-ai/open-artifacts/commit/db1a5ae99f63100a28d70742dd2a0b2e179c3915))

## [0.333.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.332.2...v0.333.0) (2026-12-04)


### Features

* **memory:** classify every write tool and route for the memory guard ([#1218](https://github.com/open-artifacts-ai/open-artifacts/issues/1218)) ([#3844](https://github.com/open-artifacts-ai/open-artifacts/issues/3844)) ([4fa28b1](https://github.com/open-artifacts-ai/open-artifacts/commit/4fa28b1e38546bc4ae4c3452992075823b575e19))

## [0.332.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.332.1...v0.332.2) (2026-12-04)


### Bug Fixes

* **auth:** enforce provider link and session safeguards ([#3765](https://github.com/open-artifacts-ai/open-artifacts/issues/3765)) ([#3774](https://github.com/open-artifacts-ai/open-artifacts/issues/3774)) ([264d8fe](https://github.com/open-artifacts-ai/open-artifacts/commit/264d8fe40bec14cd81f109d914d637cd43957abf))

## [0.332.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.332.0...v0.332.1) (2026-12-04)


### Bug Fixes

* **comments:** restore the HTML selection bubble ([#3785](https://github.com/open-artifacts-ai/open-artifacts/issues/3785)) ([#3793](https://github.com/open-artifacts-ai/open-artifacts/issues/3793)) ([b2ea86d](https://github.com/open-artifacts-ai/open-artifacts/commit/b2ea86d38c2ac1d0e789233932abff779accae4b))

## [0.332.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.331.0...v0.332.0) (2026-12-04)


### Features

* **search:** add multi-owner and date filters to Search ([#3790](https://github.com/open-artifacts-ai/open-artifacts/issues/3790)) ([6f4d30b](https://github.com/open-artifacts-ai/open-artifacts/commit/6f4d30b5550f8797776d7ad382955503919bb4d0))

## [0.331.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.330.1...v0.331.0) (2026-12-04)


### Features

* **comments:** convert HEIC attachments to JPEG (Part of [#2510](https://github.com/open-artifacts-ai/open-artifacts/issues/2510)) ([#3781](https://github.com/open-artifacts-ai/open-artifacts/issues/3781)) ([d026232](https://github.com/open-artifacts-ai/open-artifacts/commit/d026232b6cc1ce24ab04689d470980bc1b42e29f))

## [0.330.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.330.0...v0.330.1) (2026-12-04)


### Bug Fixes

* **pictures:** guide agents through local HEIC conversion ([#3782](https://github.com/open-artifacts-ai/open-artifacts/issues/3782)) ([9ec0554](https://github.com/open-artifacts-ai/open-artifacts/commit/9ec055412d46f007be19897738a767c8c1f34e33))

## [0.330.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.329.0...v0.330.0) (2026-12-03)


### Features

* **chat:** attach photos and link them in agent replies ([#3768](https://github.com/open-artifacts-ai/open-artifacts/issues/3768)) ([9919270](https://github.com/open-artifacts-ai/open-artifacts/commit/99192702b4beb6313b0f38c7436da5c00fb31fd1))

## [0.329.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.328.1...v0.329.0) (2026-12-03)


### Features

* **comments:** record unanimous team sign-offs ([#2381](https://github.com/open-artifacts-ai/open-artifacts/issues/2381)) ([#3771](https://github.com/open-artifacts-ai/open-artifacts/issues/3771)) ([52ed2cf](https://github.com/open-artifacts-ai/open-artifacts/commit/52ed2cfae911b6f3e4d4aab8e7192acb299f44f7))

## [0.328.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.328.0...v0.328.1) (2026-12-03)


### Bug Fixes

* **comments:** keep the recommendation reason inside its option ([#3773](https://github.com/open-artifacts-ai/open-artifacts/issues/3773)) ([7121a08](https://github.com/open-artifacts-ai/open-artifacts/commit/7121a08939d9ff8d28489d364d3b07a9ca18f571))

## [0.328.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.327.2...v0.328.0) (2026-12-03)


### Features

* **comments:** merge ask cards into their comments ([#3752](https://github.com/open-artifacts-ai/open-artifacts/issues/3752)) ([d562766](https://github.com/open-artifacts-ai/open-artifacts/commit/d56276643152b3e6fae7da258d6562a56822c572))


### Bug Fixes

* **bus:** keep confirmed role names across reconnects ([#3756](https://github.com/open-artifacts-ai/open-artifacts/issues/3756)) ([f534f44](https://github.com/open-artifacts-ai/open-artifacts/commit/f534f44a883a71c953f0918a063824c3ed8ea459))
* **comments:** number only element pins and hide resolved HTML marks ([#3761](https://github.com/open-artifacts-ai/open-artifacts/issues/3761)) ([#3762](https://github.com/open-artifacts-ai/open-artifacts/issues/3762)) ([23c8024](https://github.com/open-artifacts-ai/open-artifacts/commit/23c8024b62e31767c66cf809c1afebebb77e87f0))

## [0.327.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.327.1...v0.327.2) (2026-12-03)


### Bug Fixes

* **skill:** follow pull requests you open ([#2619](https://github.com/open-artifacts-ai/open-artifacts/issues/2619)) ([#3753](https://github.com/open-artifacts-ai/open-artifacts/issues/3753)) ([fd04ea5](https://github.com/open-artifacts-ai/open-artifacts/commit/fd04ea564a6b0d94889c00b3eacffa3e7563997c))

## [0.327.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.327.0...v0.327.1) (2026-12-03)


### Bug Fixes

* **bus:** count auto-named Claude sessions as unnamed in status ([#3757](https://github.com/open-artifacts-ai/open-artifacts/issues/3757)) ([1eee826](https://github.com/open-artifacts-ai/open-artifacts/commit/1eee8264ec1d2da2dfda2c04128063413e93f616))

## [0.327.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.326.0...v0.327.0) (2026-12-03)


### Features

* **search:** add filters and sort to Search and search_artifacts ([#3747](https://github.com/open-artifacts-ai/open-artifacts/issues/3747)) ([b35655b](https://github.com/open-artifacts-ai/open-artifacts/commit/b35655b86ecdef48f643547994ceb30c30905eb7))

## [0.326.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.325.0...v0.326.0) (2026-12-03)


### Features

* **comments:** support pictures on ask options ([#3731](https://github.com/open-artifacts-ai/open-artifacts/issues/3731)) ([a8e601d](https://github.com/open-artifacts-ai/open-artifacts/commit/a8e601d544e11babfbfed0e31215bf58238617ff))


### Bug Fixes

* **mcp:** quote element anchor labels in list_comments text ([#3743](https://github.com/open-artifacts-ai/open-artifacts/issues/3743)) ([9adf224](https://github.com/open-artifacts-ai/open-artifacts/commit/9adf224d0b0c335daabffc2c777c365918ee0306))
* **skill:** show existing asks in page slots ([#2968](https://github.com/open-artifacts-ai/open-artifacts/issues/2968)) ([#3736](https://github.com/open-artifacts-ai/open-artifacts/issues/3736)) ([447d58c](https://github.com/open-artifacts-ai/open-artifacts/commit/447d58c97c63523ac1e639c9fc4ddf9d6af1b76b))
* **viewer:** print the full artifact ([#3745](https://github.com/open-artifacts-ai/open-artifacts/issues/3745)) ([305e544](https://github.com/open-artifacts-ai/open-artifacts/commit/305e544ef3fc4e19011c1456b93a42e74ed43e2e))

## [0.325.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.324.1...v0.325.0) (2026-12-03)


### Features

* **chat:** let the page owner select its answering agent ([#3733](https://github.com/open-artifacts-ai/open-artifacts/issues/3733)) ([3694d01](https://github.com/open-artifacts-ai/open-artifacts/commit/3694d01826ff6d74d1c3c667065a7965cac08ac9))
* **comments:** add HTML pin entry and matching thread numbers ([#3647](https://github.com/open-artifacts-ai/open-artifacts/issues/3647)) ([#3737](https://github.com/open-artifacts-ai/open-artifacts/issues/3737)) ([7306346](https://github.com/open-artifacts-ai/open-artifacts/commit/7306346ed865a395bc82c8e17a5578e3acb0b00a))
* **comments:** let deciders add to their answers ([#2381](https://github.com/open-artifacts-ai/open-artifacts/issues/2381)) ([#3740](https://github.com/open-artifacts-ai/open-artifacts/issues/3740)) ([2092a80](https://github.com/open-artifacts-ai/open-artifacts/commit/2092a805940c63e3688b3ccec992cf2c8b27e776))
* **viewer:** add live chat beside Comments and Decisions ([#3735](https://github.com/open-artifacts-ai/open-artifacts/issues/3735)) ([17ad8c3](https://github.com/open-artifacts-ai/open-artifacts/commit/17ad8c37eecbecde3bc7386bab93934dd3ebe737))

## [0.324.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.324.0...v0.324.1) (2026-12-03)


### Bug Fixes

* **billing:** route Business inquiries to the recorded contact form ([#3730](https://github.com/open-artifacts-ai/open-artifacts/issues/3730)) ([eee76c1](https://github.com/open-artifacts-ai/open-artifacts/commit/eee76c191793c51f83619ff5cd93e88fba039afd))

## [0.324.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.323.1...v0.324.0) (2026-12-03)


### Features

* **comments:** carry HTML pins across versions ([#3646](https://github.com/open-artifacts-ai/open-artifacts/issues/3646)) ([#3725](https://github.com/open-artifacts-ai/open-artifacts/issues/3725)) ([3577c28](https://github.com/open-artifacts-ai/open-artifacts/commit/3577c28fd197ca64b3f0f1f5161f8e91d9408642))
* **comments:** let the decider pass a work ask to another editor ([#2381](https://github.com/open-artifacts-ai/open-artifacts/issues/2381)) ([#3728](https://github.com/open-artifacts-ai/open-artifacts/issues/3728)) ([3a96881](https://github.com/open-artifacts-ai/open-artifacts/commit/3a96881a029eb899de583146e56eed4e8da997c8))


### Bug Fixes

* **landing:** show outside-sharing controls on every plan ([#3729](https://github.com/open-artifacts-ai/open-artifacts/issues/3729)) ([b02a66e](https://github.com/open-artifacts-ai/open-artifacts/commit/b02a66ef8048d97d9a149be5ac20a305af37fe24))

## [0.323.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.323.0...v0.323.1) (2026-12-03)


### Bug Fixes

* **skill:** explain embedded asks in the served skill and bus habits ([#3704](https://github.com/open-artifacts-ai/open-artifacts/issues/3704)) ([c7580f2](https://github.com/open-artifacts-ai/open-artifacts/commit/c7580f2e70201dd7087e786eb29c95901fb3cf43))

## [0.323.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.322.1...v0.323.0) (2026-12-03)


### Features

* **chat:** MCP message listing, posting and the chat notice ([#3624](https://github.com/open-artifacts-ai/open-artifacts/issues/3624) slice 1B) ([#3715](https://github.com/open-artifacts-ai/open-artifacts/issues/3715)) ([b5db86e](https://github.com/open-artifacts-ai/open-artifacts/commit/b5db86e0ddf4946538013181ef7175e51271d3c6))

## [0.322.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.322.0...v0.322.1) (2026-12-03)


### Bug Fixes

* **comments:** notify people mentioned by their own agents ([#3717](https://github.com/open-artifacts-ai/open-artifacts/issues/3717)) ([#3722](https://github.com/open-artifacts-ai/open-artifacts/issues/3722)) ([74a7d86](https://github.com/open-artifacts-ai/open-artifacts/commit/74a7d86893204b2a020223aea09f8f8c24aa94d2))

## [0.322.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.321.0...v0.322.0) (2026-12-03)


### Features

* **staging:** serve staging-blog.open-artifacts.com as a site host ([#3313](https://github.com/open-artifacts-ai/open-artifacts/issues/3313)) ([#3719](https://github.com/open-artifacts-ai/open-artifacts/issues/3719)) ([28954a9](https://github.com/open-artifacts-ai/open-artifacts/commit/28954a99e4538d65cb5029ae88506326c7056d49))

## [0.321.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.320.0...v0.321.0) (2026-12-03)


### Features

* **chat:** expose a page's chat setting on the artifact ([#3624](https://github.com/open-artifacts-ai/open-artifacts/issues/3624)) ([#3709](https://github.com/open-artifacts-ai/open-artifacts/issues/3709)) ([bf4ae8f](https://github.com/open-artifacts-ai/open-artifacts/commit/bf4ae8f3cfa9c317a41afc6144933975e0213905))

## [0.320.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.319.0...v0.320.0) (2026-12-03)


### Features

* **comments:** a named teammate's pick settles a work choice ([#2381](https://github.com/open-artifacts-ai/open-artifacts/issues/2381)) ([#3708](https://github.com/open-artifacts-ai/open-artifacts/issues/3708)) ([b4c81f0](https://github.com/open-artifacts-ai/open-artifacts/commit/b4c81f062dd6908d1c4f035a2ab60ed9a40bf3de))

## [0.319.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.318.1...v0.319.0) (2026-12-03)


### Features

* **comments:** numbered pins on HTML elements ([#3645](https://github.com/open-artifacts-ai/open-artifacts/issues/3645)) ([#3705](https://github.com/open-artifacts-ai/open-artifacts/issues/3705)) ([f1c2eaa](https://github.com/open-artifacts-ai/open-artifacts/commit/f1c2eaa0ff404c969fd1c51b1269fae00807e51c))

## [0.318.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.318.0...v0.318.1) (2026-12-03)


### Bug Fixes

* **bus-cli:** no chat line after a thread answer in the output style ([#3649](https://github.com/open-artifacts-ai/open-artifacts/issues/3649)) ([#3700](https://github.com/open-artifacts-ai/open-artifacts/issues/3700)) ([282ba21](https://github.com/open-artifacts-ai/open-artifacts/commit/282ba21c0cccd671bb697aecbcab8f2eac43a672))

## [0.318.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.317.0...v0.318.0) (2026-12-03)


### Features

* **bus:** [#3593](https://github.com/open-artifacts-ai/open-artifacts/issues/3593) Phase 2: must-link credentials refuse proof-less writes; doctor reads server truth ([#3673](https://github.com/open-artifacts-ai/open-artifacts/issues/3673)) ([b2ca6df](https://github.com/open-artifacts-ai/open-artifacts/commit/b2ca6df6e8fbe033f1974fab1eec8ba28178b6ae))
* **login:** the domain join stops at a seat limit the owner sets ([#2580](https://github.com/open-artifacts-ai/open-artifacts/issues/2580)) ([#3670](https://github.com/open-artifacts-ai/open-artifacts/issues/3670)) ([9458832](https://github.com/open-artifacts-ai/open-artifacts/commit/945883238b1b2f3e508ef477d8e2adb68756cc30))

## [0.317.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.316.1...v0.317.0) (2026-12-03)


### Features

* **sites:** hub mode for custom-domain sites ([#3313](https://github.com/open-artifacts-ai/open-artifacts/issues/3313) Slice 2) ([#3665](https://github.com/open-artifacts-ai/open-artifacts/issues/3665)) ([046357a](https://github.com/open-artifacts-ai/open-artifacts/commit/046357a8887a12657498671f0ea0ef16a86db189))

## [0.316.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.316.0...v0.316.1) (2026-12-03)


### Bug Fixes

* **share:** a removed or suspended recipient is told to be restored, not replaced ([#3633](https://github.com/open-artifacts-ai/open-artifacts/issues/3633) follow-up) ([#3682](https://github.com/open-artifacts-ai/open-artifacts/issues/3682)) ([9ed0832](https://github.com/open-artifacts-ai/open-artifacts/commit/9ed0832ea74b676f38243984a1d19e96eefa8bc0))

## [0.316.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.315.1...v0.316.0) (2026-12-03)


### Features

* **migrations:** drop the four dead notification settings columns ([#3024](https://github.com/open-artifacts-ai/open-artifacts/issues/3024) step 8) ([#3688](https://github.com/open-artifacts-ai/open-artifacts/issues/3688)) ([2498ff7](https://github.com/open-artifacts-ai/open-artifacts/commit/2498ff72f860e1e706fc3d9cf207d1fbf3f35f3d))


### Bug Fixes

* **billing:** let POST /seats through the billing gate ([#2580](https://github.com/open-artifacts-ai/open-artifacts/issues/2580)) ([#3693](https://github.com/open-artifacts-ai/open-artifacts/issues/3693)) ([b155c21](https://github.com/open-artifacts-ai/open-artifacts/commit/b155c21a7312c9bc92088ff109a829bced3bff86))

## [0.315.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.315.0...v0.315.1) (2026-12-03)


### Bug Fixes

* **bus:** role-holder-face waits for the hub reply, not a 300 ms clock ([#2700](https://github.com/open-artifacts-ai/open-artifacts/issues/2700)) ([#3680](https://github.com/open-artifacts-ai/open-artifacts/issues/3680)) ([7841621](https://github.com/open-artifacts-ai/open-artifacts/commit/784162184cb47cfd79ba1a229e645732b6b8c512))

## [0.315.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.314.0...v0.315.0) (2026-12-03)


### Features

* **comments:** pin HTML elements by heading or text ([#3644](https://github.com/open-artifacts-ai/open-artifacts/issues/3644)) ([#3675](https://github.com/open-artifacts-ai/open-artifacts/issues/3675)) ([884bc38](https://github.com/open-artifacts-ai/open-artifacts/commit/884bc382a8ec524acbebdcac39e8c323cf735038))
* **sites:** custom-domain sites, Mode 1 ([#3313](https://github.com/open-artifacts-ai/open-artifacts/issues/3313) Slice 1) ([#3674](https://github.com/open-artifacts-ai/open-artifacts/issues/3674)) ([a19812d](https://github.com/open-artifacts-ai/open-artifacts/commit/a19812d39fa8538828e5538068f754837f88f142))

## [0.314.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.313.0...v0.314.0) (2026-12-03)


### Features

* **chat:** a page's chat with its agent, stored with the page ([#3624](https://github.com/open-artifacts-ai/open-artifacts/issues/3624) slice 1A) ([#3678](https://github.com/open-artifacts-ai/open-artifacts/issues/3678)) ([745b4c4](https://github.com/open-artifacts-ai/open-artifacts/commit/745b4c45da94d6884e02c0a9558c33bf449ea712))

## [0.313.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.312.4...v0.313.0) (2026-12-03)


### Features

* **agents:** the project rail ([#3533](https://github.com/open-artifacts-ai/open-artifacts/issues/3533) option C) ([#3663](https://github.com/open-artifacts-ai/open-artifacts/issues/3663)) ([f0f95c3](https://github.com/open-artifacts-ai/open-artifacts/commit/f0f95c3e33ea9341ffd3fb7c2aa8e1d7cd3db4d4))


### Bug Fixes

* **agents:** answer a comment in its thread only, never again in chat ([#3649](https://github.com/open-artifacts-ai/open-artifacts/issues/3649)) ([#3650](https://github.com/open-artifacts-ai/open-artifacts/issues/3650)) ([d21b9f8](https://github.com/open-artifacts-ai/open-artifacts/commit/d21b9f891b07b5fc1ff59e0b829914f6072def38))

## [0.312.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.312.3...v0.312.4) (2026-12-03)


### Bug Fixes

* **bus:** a rename's name_chosen is not pi's alone ([#3652](https://github.com/open-artifacts-ai/open-artifacts/issues/3652)) ([#3655](https://github.com/open-artifacts-ai/open-artifacts/issues/3655)) ([faca183](https://github.com/open-artifacts-ai/open-artifacts/commit/faca183d2e1dc112c9697b0cde705725e383eacd))
* **library:** ?agent= reads live names for every owner in a scan batch ([#2700](https://github.com/open-artifacts-ai/open-artifacts/issues/2700)) ([#3669](https://github.com/open-artifacts-ai/open-artifacts/issues/3669)) ([aaa40b8](https://github.com/open-artifacts-ai/open-artifacts/commit/aaa40b870d857d25454acc762fd7c049cb8994e4))

## [0.312.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.312.2...v0.312.3) (2026-12-03)


### Bug Fixes

* **bus:** [#3593](https://github.com/open-artifacts-ai/open-artifacts/issues/3593) Phase 1: link proofs survive ps timeouts and daemon restarts ([#3664](https://github.com/open-artifacts-ai/open-artifacts/issues/3664)) ([b26473d](https://github.com/open-artifacts-ai/open-artifacts/commit/b26473d18909f4ec2a543f63ceaf5b44d34c7c24))
* **bus:** Antigravity conversations on one process no longer evict each other ([#3593](https://github.com/open-artifacts-ai/open-artifacts/issues/3593)) ([#3659](https://github.com/open-artifacts-ai/open-artifacts/issues/3659)) ([c46c695](https://github.com/open-artifacts-ai/open-artifacts/commit/c46c6955f44b0ff252664b05e16a91c2b998d33b))

## [0.312.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.312.1...v0.312.2) (2026-12-03)


### Bug Fixes

* **bus:** native-ref lookup honours the away grace with a daemon confirm ([#3593](https://github.com/open-artifacts-ai/open-artifacts/issues/3593)) ([#3660](https://github.com/open-artifacts-ai/open-artifacts/issues/3660)) ([f307e01](https://github.com/open-artifacts-ai/open-artifacts/commit/f307e0137331f169b6dfeb9855feccf568aca011))
* **share:** a share to someone who can't log in warns, not promises a code ([#3620](https://github.com/open-artifacts-ai/open-artifacts/issues/3620)) ([#3633](https://github.com/open-artifacts-ai/open-artifacts/issues/3633)) ([b664162](https://github.com/open-artifacts-ai/open-artifacts/commit/b66416232773059b9e08f0b31b65d98345d701dd))

## [0.312.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.312.0...v0.312.1) (2026-12-03)


### Bug Fixes

* **bus:** check Codex thread locks every sync on Linux ([#3642](https://github.com/open-artifacts-ai/open-artifacts/issues/3642)) ([42a8ef8](https://github.com/open-artifacts-ai/open-artifacts/commit/42a8ef8ed328f38fcadd199f204246558aa9aad2))

## [0.312.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.311.0...v0.312.0) (2026-12-03)


### Features

* **notifications:** the new Settings page, one interrupt level, a pause, and a test notification ([#3024](https://github.com/open-artifacts-ai/open-artifacts/issues/3024)) ([#3615](https://github.com/open-artifacts-ai/open-artifacts/issues/3615)) ([01fb1b6](https://github.com/open-artifacts-ai/open-artifacts/commit/01fb1b63f279dfabda03b63bded8545228080ab3))

## [0.311.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.310.0...v0.311.0) (2026-12-03)


### Features

* **inbox:** the red dot counts what the list shows, and the unused kinds go ([#3024](https://github.com/open-artifacts-ai/open-artifacts/issues/3024) step 5) ([#3640](https://github.com/open-artifacts-ai/open-artifacts/issues/3640)) ([28dec48](https://github.com/open-artifacts-ai/open-artifacts/commit/28dec487ba68c83b3393b89440421c0b1a982ae5))
* **setup:** no push key step, no VAPID env ([#3024](https://github.com/open-artifacts-ai/open-artifacts/issues/3024) step 6) ([#3641](https://github.com/open-artifacts-ai/open-artifacts/issues/3641)) ([f7d7178](https://github.com/open-artifacts-ai/open-artifacts/commit/f7d7178fe433f95236b4b82a24a680971590c89b))

## [0.310.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.309.1...v0.310.0) (2026-12-03)


### Features

* **sites:** pin a Hub page's version, and publish latest again ([#3313](https://github.com/open-artifacts-ai/open-artifacts/issues/3313)) ([#3639](https://github.com/open-artifacts-ai/open-artifacts/issues/3639)) ([904439a](https://github.com/open-artifacts-ai/open-artifacts/commit/904439afe8040ec0c84fb5f46890706d37e32fa2))

## [0.309.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.309.0...v0.309.1) (2026-12-02)


### Bug Fixes

* **doctor:** fail when a linked session's connection carries no proof ([#3593](https://github.com/open-artifacts-ai/open-artifacts/issues/3593)) ([#3636](https://github.com/open-artifacts-ai/open-artifacts/issues/3636)) ([481be63](https://github.com/open-artifacts-ai/open-artifacts/commit/481be63cc515e8ce583344fadad423542aa3cf2b))
* **viewer:** the server names the sharer to a guest viewer ([#3619](https://github.com/open-artifacts-ai/open-artifacts/issues/3619)) ([#3622](https://github.com/open-artifacts-ai/open-artifacts/issues/3622)) ([c0e1b18](https://github.com/open-artifacts-ai/open-artifacts/commit/c0e1b18b10a70db7a49a816f3673e5fd28449be2))

## [0.309.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.308.0...v0.309.0) (2026-12-02)


### Features

* **agents:** the Agents page is a list plus a side panel ([#3533](https://github.com/open-artifacts-ai/open-artifacts/issues/3533) slice 2) ([#3607](https://github.com/open-artifacts-ai/open-artifacts/issues/3607)) ([66a709a](https://github.com/open-artifacts-ai/open-artifacts/commit/66a709a9e79eb9b0ee470267a0ccd96f00e95ff8))


### Bug Fixes

* **comments:** a cold hub no longer drops the page agent; the first note shows it in flight ([#3610](https://github.com/open-artifacts-ai/open-artifacts/issues/3610)) ([#3611](https://github.com/open-artifacts-ai/open-artifacts/issues/3611)) ([7c444e5](https://github.com/open-artifacts-ai/open-artifacts/commit/7c444e551df4bf4e5e09936014f5fd4a3d4d016b))

## [0.308.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.307.0...v0.308.0) (2026-12-02)


### Features

* **bus:** fold accented names to ASCII instead of agent-N ([#1706](https://github.com/open-artifacts-ai/open-artifacts/issues/1706)) ([#3609](https://github.com/open-artifacts-ai/open-artifacts/issues/3609)) ([2ac2fdb](https://github.com/open-artifacts-ai/open-artifacts/commit/2ac2fdba65861fdd2a1f54582d07a09fe0bef141))
* **sites:** docs sync, Hub themes and the in-app Hub CMS ([#3313](https://github.com/open-artifacts-ai/open-artifacts/issues/3313)) ([#3605](https://github.com/open-artifacts-ai/open-artifacts/issues/3605)) ([5f6a15d](https://github.com/open-artifacts-ai/open-artifacts/commit/5f6a15d539072c59ca6517936f0559faa5655dcd))


### Bug Fixes

* **bus:** OpenCode sends the session title as typed ([#1704](https://github.com/open-artifacts-ai/open-artifacts/issues/1704)) ([#3608](https://github.com/open-artifacts-ai/open-artifacts/issues/3608)) ([696b90c](https://github.com/open-artifacts-ai/open-artifacts/commit/696b90c4f77ad63366f4534f03fb2a9609af957c))
* **comments:** warn on unmatched [@mentions](https://github.com/mentions) and guard missing list ([#2306](https://github.com/open-artifacts-ai/open-artifacts/issues/2306)) ([#3599](https://github.com/open-artifacts-ai/open-artifacts/issues/3599)) ([ac4d185](https://github.com/open-artifacts-ai/open-artifacts/commit/ac4d18516cd7cc98d3fbdf32839cc6ea9675a368))

## [0.307.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.306.2...v0.307.0) (2026-12-02)


### Features

* **notifications:** mute your own agent from a thread and a connection from Settings ([#2921](https://github.com/open-artifacts-ai/open-artifacts/issues/2921), [#2860](https://github.com/open-artifacts-ai/open-artifacts/issues/2860)) ([#3597](https://github.com/open-artifacts-ai/open-artifacts/issues/3597)) ([42a0eef](https://github.com/open-artifacts-ai/open-artifacts/commit/42a0eeffd28ac33380bb751fd1cdb57e9ebc8b4a))

## [0.306.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.306.1...v0.306.2) (2026-12-02)


### Bug Fixes

* **comments:** deliver outstanding person mentions after sharing ([#3567](https://github.com/open-artifacts-ai/open-artifacts/issues/3567)) ([#3600](https://github.com/open-artifacts-ai/open-artifacts/issues/3600)) ([1e6253d](https://github.com/open-artifacts-ai/open-artifacts/commit/1e6253d54c68ca1ad920c08b358170d3d4efab66))

## [0.306.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.306.0...v0.306.1) (2026-12-02)


### Bug Fixes

* **inbox:** mention quotes count 120 characters as the server does ([#2570](https://github.com/open-artifacts-ai/open-artifacts/issues/2570)) ([#3598](https://github.com/open-artifacts-ai/open-artifacts/issues/3598)) ([f678c20](https://github.com/open-artifacts-ai/open-artifacts/commit/f678c205008f6a6f0ee67802021d980ef3f06cc2))

## [0.306.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.305.0...v0.306.0) (2026-12-02)


### Features

* **agents:** Settings › Agents holds what the Agents page no longer carries ([#3533](https://github.com/open-artifacts-ai/open-artifacts/issues/3533) slice 1) ([#3590](https://github.com/open-artifacts-ai/open-artifacts/issues/3590)) ([2fd7a38](https://github.com/open-artifacts-ai/open-artifacts/commit/2fd7a38f0682961c0fc6197b60411e4190538c5e))
* **dashboard:** let owners control outside sharing on every plan ([#3595](https://github.com/open-artifacts-ai/open-artifacts/issues/3595)) ([9f0fdac](https://github.com/open-artifacts-ai/open-artifacts/commit/9f0fdac86d7bdf62ad0fcae0f9e776335fe16c85))


### Bug Fixes

* **docs:** explain agent mentions and thread replies ([#1792](https://github.com/open-artifacts-ai/open-artifacts/issues/1792)) ([#3596](https://github.com/open-artifacts-ai/open-artifacts/issues/3596)) ([2903133](https://github.com/open-artifacts-ai/open-artifacts/commit/290313366c3ab5ee43fc6f1d0b62bd88f6fee4ca))
* **runtime:** keep the pin Ask chip clickable during page load ([#3181](https://github.com/open-artifacts-ai/open-artifacts/issues/3181)) ([#3594](https://github.com/open-artifacts-ai/open-artifacts/issues/3594)) ([fc44d4e](https://github.com/open-artifacts-ai/open-artifacts/commit/fc44d4efb8ce9af1b3ac407f94001a8cba573d54))

## [0.305.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.304.2...v0.305.0) (2026-12-02)


### Features

* **slugs:** signup-only reserved brand slugs (open-artifacts-cloud[#677](https://github.com/open-artifacts-ai/open-artifacts/issues/677)) ([#3592](https://github.com/open-artifacts-ai/open-artifacts/issues/3592)) ([a8980f2](https://github.com/open-artifacts-ai/open-artifacts/commit/a8980f249ae81d72ec2f5b65e0d0f635eb0fcaa4))

## [0.304.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.304.1...v0.304.2) (2026-12-02)


### Bug Fixes

* **bus:** prevent BusHub alarm hot-loop on protected newest receipt ([#3582](https://github.com/open-artifacts-ai/open-artifacts/issues/3582)) ([#3585](https://github.com/open-artifacts-ai/open-artifacts/issues/3585)) ([8613653](https://github.com/open-artifacts-ai/open-artifacts/commit/8613653309acbf92d9462eaabff43e5882c9ea60))

## [0.304.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.304.0...v0.304.1) (2026-12-02)


### Bug Fixes

* **bus:** catch transient ProcStartUnknownError in agy-watch liveness check ([#3583](https://github.com/open-artifacts-ai/open-artifacts/issues/3583)) ([#3584](https://github.com/open-artifacts-ai/open-artifacts/issues/3584)) ([72ac5a7](https://github.com/open-artifacts-ai/open-artifacts/commit/72ac5a71d3cd3f10c84f4b422e077bfab37aeaaa))

## [0.304.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.303.1...v0.304.0) (2026-12-01)


### Features

* **bus:** support OpenCode v1 and CyberStrike via shared in-process plugin ([#3577](https://github.com/open-artifacts-ai/open-artifacts/issues/3577)) ([#3578](https://github.com/open-artifacts-ai/open-artifacts/issues/3578)) ([342eed8](https://github.com/open-artifacts-ai/open-artifacts/commit/342eed87efbace13603ce739068414ea819d93ee))

## [0.303.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.303.0...v0.303.1) (2026-12-01)


### Bug Fixes

* **test:** pin clock in plan-billing Solo manage billing tests ([#3579](https://github.com/open-artifacts-ai/open-artifacts/issues/3579)) ([b814f2d](https://github.com/open-artifacts-ai/open-artifacts/commit/b814f2d9ecc6e745edff71b0bda3f7f1f63c359a))

## [0.303.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.302.0...v0.303.0) (2026-11-30)


### Features

* **email:** send invited mention and combined share-and-mention emails ([#3565](https://github.com/open-artifacts-ai/open-artifacts/issues/3565) Slice 2) ([#3570](https://github.com/open-artifacts-ai/open-artifacts/issues/3570)) ([938c2b1](https://github.com/open-artifacts-ai/open-artifacts/commit/938c2b18076add410b296f7094955f746a4090f4))

## [0.302.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.301.1...v0.302.0) (2026-11-30)


### Features

* **mentions:** show full address and Invited badge for pending invitees ([#3565](https://github.com/open-artifacts-ai/open-artifacts/issues/3565) Slice 1) ([#3568](https://github.com/open-artifacts-ai/open-artifacts/issues/3568)) ([1586382](https://github.com/open-artifacts-ai/open-artifacts/commit/1586382b32bd36a945945e1220afada142dc5146))

## [0.301.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.301.0...v0.301.1) (2026-11-30)


### Bug Fixes

* **comments:** send notification emails for person [@mentions](https://github.com/mentions) ([#3564](https://github.com/open-artifacts-ai/open-artifacts/issues/3564)) ([#3566](https://github.com/open-artifacts-ai/open-artifacts/issues/3566)) ([d28f183](https://github.com/open-artifacts-ai/open-artifacts/commit/d28f183fd8c67afec68cdce6b39a0d83b204830f))

## [0.301.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.300.0...v0.301.0) (2026-11-30)


### Features

* **dashboard:** Settings &gt; Integrations GitHub App UI & per-agent/PAT repo-reads opt-in ([#2619](https://github.com/open-artifacts-ai/open-artifacts/issues/2619)) ([#3562](https://github.com/open-artifacts-ai/open-artifacts/issues/3562)) ([2fa0687](https://github.com/open-artifacts-ai/open-artifacts/commit/2fa06873af061e49aa31f73893dd6466a1852ad3))

## [0.300.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.299.0...v0.300.0) (2026-11-30)


### Features

* **github:** add App manifest setup, token minting, repo CRUD and cached reads (Refs [#2619](https://github.com/open-artifacts-ai/open-artifacts/issues/2619)) ([#3560](https://github.com/open-artifacts-ai/open-artifacts/issues/3560)) ([7efa025](https://github.com/open-artifacts-ai/open-artifacts/commit/7efa0258cdfc28bc0db58b000969de2eef646202))

## [0.299.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.298.0...v0.299.0) (2026-11-30)


### Features

* **github:** add webhook events and bus PR/repo follows (Refs [#2619](https://github.com/open-artifacts-ai/open-artifacts/issues/2619)) ([#3551](https://github.com/open-artifacts-ai/open-artifacts/issues/3551)) ([dcca62f](https://github.com/open-artifacts-ai/open-artifacts/commit/dcca62fb44fb46d33d6908dd89de98f46ececb40))

## [0.298.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.297.1...v0.298.0) (2026-11-30)


### Features

* **bus:** add macOS menu-bar helper to restore and start agents ([#3531](https://github.com/open-artifacts-ai/open-artifacts/issues/3531)) ([#3549](https://github.com/open-artifacts-ai/open-artifacts/issues/3549)) ([e2bd602](https://github.com/open-artifacts-ai/open-artifacts/commit/e2bd6022085b0712a05193c4008c1d5c5404d222))

## [0.297.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.297.0...v0.297.1) (2026-11-30)


### Bug Fixes

* **inbox:** resolve agent role at item timestamp after handover ([#3544](https://github.com/open-artifacts-ai/open-artifacts/issues/3544)) ([#3547](https://github.com/open-artifacts-ai/open-artifacts/issues/3547)) ([1560f63](https://github.com/open-artifacts-ai/open-artifacts/commit/1560f63b7ab3f151baf2430fda34eb6e6e2cde94))

## [0.297.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.296.0...v0.297.0) (2026-11-30)


### Features

* **bus:** add 3-state delivery receipts, age-stamps, replace_key, and unknown_agent hints ([#3543](https://github.com/open-artifacts-ai/open-artifacts/issues/3543)) ([715bad6](https://github.com/open-artifacts-ai/open-artifacts/commit/715bad6709e0ce1083037a0b38e2fe50affdb42b))

## [0.296.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.295.1...v0.296.0) (2026-11-30)


### Features

* **bus:** wake idle/unloaded Codex threads via app-server socket ([#3539](https://github.com/open-artifacts-ai/open-artifacts/issues/3539) Slice 1) ([#3541](https://github.com/open-artifacts-ai/open-artifacts/issues/3541)) ([499e565](https://github.com/open-artifacts-ai/open-artifacts/commit/499e5659660feba58a2b96fecca9b20e8628ef61))

## [0.295.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.295.0...v0.295.1) (2026-11-30)


### Bug Fixes

* **dashboard:** order sidebar nav as Library, Inbox, Agents ([#3534](https://github.com/open-artifacts-ai/open-artifacts/issues/3534)) ([#3535](https://github.com/open-artifacts-ai/open-artifacts/issues/3535)) ([e667e68](https://github.com/open-artifacts-ai/open-artifacts/commit/e667e68ee44294969c59a4c0c9510f1fe91a8dbc))

## [0.295.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.294.2...v0.295.0) (2026-11-30)


### Features

* **bus:** add oa-bus restore and oa-bus start in the terminal ([#3530](https://github.com/open-artifacts-ai/open-artifacts/issues/3530)) ([#3537](https://github.com/open-artifacts-ai/open-artifacts/issues/3537)) ([b4a09ac](https://github.com/open-artifacts-ai/open-artifacts/commit/b4a09aca2f617b47e0227bb03042c993fe162706))


### Bug Fixes

* **comments:** show delete confirmation directly below comment header ([#3536](https://github.com/open-artifacts-ai/open-artifacts/issues/3536)) ([f3dc8d3](https://github.com/open-artifacts-ai/open-artifacts/commit/f3dc8d302164dcb68bd5c8a2e7fad2f37c5f182a))

## [0.294.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.294.1...v0.294.2) (2026-11-30)


### Bug Fixes

* **viewer:** show linked agent name in page publisher line and library ([#3527](https://github.com/open-artifacts-ai/open-artifacts/issues/3527)) ([#3528](https://github.com/open-artifacts-ai/open-artifacts/issues/3528)) ([d3a6633](https://github.com/open-artifacts-ai/open-artifacts/commit/d3a6633b697cb125381e2bfb0bc7aa3fbab0bfff))

## [0.294.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.294.0...v0.294.1) (2026-11-30)


### Bug Fixes

* **inbox:** render handover card on /inbox and close stale takeovers ([#3524](https://github.com/open-artifacts-ai/open-artifacts/issues/3524)) ([#3525](https://github.com/open-artifacts-ai/open-artifacts/issues/3525)) ([5b10073](https://github.com/open-artifacts-ai/open-artifacts/commit/5b1007385da5386ba3ccc67e251d106e8fa7eeb3))

## [0.294.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.293.4...v0.294.0) (2026-11-29)


### Features

* **pi:** expose create_upload and publish_artifact directly in Pi 1.6 (Refs [#3167](https://github.com/open-artifacts-ai/open-artifacts/issues/3167)) ([#3517](https://github.com/open-artifacts-ai/open-artifacts/issues/3517)) ([13e4663](https://github.com/open-artifacts-ai/open-artifacts/commit/13e466369be6decc87e08dc25e9c0b8e0500c1ba))


### Bug Fixes

* **asks:** bypass browser HTTP cache on ask-slots refetch and invalidate on status/edit/take-back ([#3504](https://github.com/open-artifacts-ai/open-artifacts/issues/3504)) ([#3509](https://github.com/open-artifacts-ai/open-artifacts/issues/3509)) ([1a74335](https://github.com/open-artifacts-ai/open-artifacts/commit/1a743351e00da976b04ee4f96864ed5b0274646c))
* **bus:** replay unacked notices from half-open sockets on reconnect ([#3514](https://github.com/open-artifacts-ai/open-artifacts/issues/3514)) ([#3518](https://github.com/open-artifacts-ai/open-artifacts/issues/3518)) ([e05b7e4](https://github.com/open-artifacts-ai/open-artifacts/commit/e05b7e47a1fcc6adefaf83c0cfba33bb504990b0))

## [0.293.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.293.3...v0.293.4) (2026-11-29)


### Bug Fixes

* **ci:** remove sleep baseline and exemptions, catch [#3091](https://github.com/open-artifacts-ai/open-artifacts/issues/3091) shapes ([#3115](https://github.com/open-artifacts-ai/open-artifacts/issues/3115)) ([#3474](https://github.com/open-artifacts-ai/open-artifacts/issues/3474)) ([8c2057d](https://github.com/open-artifacts-ai/open-artifacts/commit/8c2057dd6c93a98658bedaedcdb1291ae5b61a63))

## [0.293.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.293.2...v0.293.3) (2026-11-29)


### Bug Fixes

* **bus:** link sessions across multiple instances and report link failures ([#3290](https://github.com/open-artifacts-ai/open-artifacts/issues/3290)) ([#3493](https://github.com/open-artifacts-ai/open-artifacts/issues/3493)) ([d1a4cea](https://github.com/open-artifacts-ai/open-artifacts/commit/d1a4ceac96e4a65e6dba78b8940b5160c9244412))

## [0.293.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.293.1...v0.293.2) (2026-11-29)


### Bug Fixes

* **bus:** discover fresh untouched Codex 0.172.0 TUIs at startup ([#3027](https://github.com/open-artifacts-ai/open-artifacts/issues/3027)) ([#3494](https://github.com/open-artifacts-ai/open-artifacts/issues/3494)) ([6e414a5](https://github.com/open-artifacts-ai/open-artifacts/commit/6e414a58a1ae4730f73f033e5aebdab1a585a682))

## [0.293.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.293.0...v0.293.1) (2026-11-29)


### Bug Fixes

* **mcp:** mirror unlinked note and CPU nudge into structuredContent.notices ([#3473](https://github.com/open-artifacts-ai/open-artifacts/issues/3473)) ([#3501](https://github.com/open-artifacts-ai/open-artifacts/issues/3501)) ([9dfa75c](https://github.com/open-artifacts-ai/open-artifacts/commit/9dfa75cb2cdd4296e6f0191ed4f2285b6a35f4c4))

## [0.293.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.292.0...v0.293.0) (2026-11-29)


### Features

* **agents:** note permission-wait harness coverage on Agents page (Refs [#3363](https://github.com/open-artifacts-ai/open-artifacts/issues/3363)) ([#3507](https://github.com/open-artifacts-ai/open-artifacts/issues/3507)) ([d8511f0](https://github.com/open-artifacts-ai/open-artifacts/commit/d8511f0d57fa54fbc888a28ab82ba79a83a95ad1))
* **mcp:** keep default list/read payloads under 10 KiB and pin instructions &lt;= 2,000 chars ([#3473](https://github.com/open-artifacts-ai/open-artifacts/issues/3473)) ([#3502](https://github.com/open-artifacts-ai/open-artifacts/issues/3502)) ([23a7c13](https://github.com/open-artifacts-ai/open-artifacts/commit/23a7c137054f22aeccf9c7dfc6383b114930ffb0))


### Bug Fixes

* **bus:** negotiate hello cap limits across hub and daemon ([#3499](https://github.com/open-artifacts-ai/open-artifacts/issues/3499)) ([30bd6ae](https://github.com/open-artifacts-ai/open-artifacts/commit/30bd6ae494110d39d8397019862c6c1166e76fb8))
* **bus:** preserve role holder row and mail across same-machine /clear ([#3424](https://github.com/open-artifacts-ai/open-artifacts/issues/3424)) ([#3491](https://github.com/open-artifacts-ai/open-artifacts/issues/3491)) ([17f4738](https://github.com/open-artifacts-ai/open-artifacts/commit/17f473822887fd3202a8adb3cdd41051b13d18e7))
* **bus:** retry transient procStart miss before IPC in mcpProof ([#3508](https://github.com/open-artifacts-ai/open-artifacts/issues/3508)) ([0d6b7bc](https://github.com/open-artifacts-ai/open-artifacts/commit/0d6b7bc4d6dad341137ea5c0d7c34b40e5a0dfc7))

## [0.292.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.291.0...v0.292.0) (2026-11-29)


### Features

* **library:** add Who can see filters and column labels ([#3292](https://github.com/open-artifacts-ai/open-artifacts/issues/3292)) ([#3483](https://github.com/open-artifacts-ai/open-artifacts/issues/3483)) ([103e0b2](https://github.com/open-artifacts-ai/open-artifacts/commit/103e0b240e3e6055bf32489f6249694182ccaf23))
* **oauth:** enable Client ID Metadata Documents (CIMD) (Refs [#3473](https://github.com/open-artifacts-ai/open-artifacts/issues/3473)) ([#3500](https://github.com/open-artifacts-ai/open-artifacts/issues/3500)) ([27b2f5d](https://github.com/open-artifacts-ai/open-artifacts/commit/27b2f5d3224debb4a806e5f62c29e269e9add38b))
* **roles:** add away-holder browser push and transfer counts to handover card ([#3497](https://github.com/open-artifacts-ai/open-artifacts/issues/3497)) ([5306181](https://github.com/open-artifacts-ai/open-artifacts/commit/5306181f404962d034b4f632101aeb21bbc91e0b))

## [0.291.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.290.0...v0.291.0) (2026-11-29)


### Features

* **mentions:** add held pre-send hint, mention-owner-instead, rate/agent lines, and share tick copy ([#3487](https://github.com/open-artifacts-ai/open-artifacts/issues/3487)) ([201d2c8](https://github.com/open-artifacts-ai/open-artifacts/commit/201d2c8f7c513aa83bfa78270aba103db18660fd))


### Bug Fixes

* **bus:** log skill refresh errors and fix added-instance refresh ([#3248](https://github.com/open-artifacts-ai/open-artifacts/issues/3248)) ([#3496](https://github.com/open-artifacts-ai/open-artifacts/issues/3496)) ([abd9626](https://github.com/open-artifacts-ai/open-artifacts/commit/abd96263cc6d98436c614d1cbfcf52fc50bf1fce))
* **bus:** preserve global agy plugin owned by another bus home on uninstall ([#3489](https://github.com/open-artifacts-ai/open-artifacts/issues/3489)) ([c905cb2](https://github.com/open-artifacts-ai/open-artifacts/commit/c905cb2213d354a3c908200b8ba857db6a71d6a3))
* **bus:** remove share notices ([#3293](https://github.com/open-artifacts-ai/open-artifacts/issues/3293)) ([#3485](https://github.com/open-artifacts-ai/open-artifacts/issues/3485)) ([6c98b00](https://github.com/open-artifacts-ai/open-artifacts/commit/6c98b002f506ca45bec3359f313b374e70471f6f))
* **bus:** retry transient Claude Code link proofs and surface unlinked status ([#3490](https://github.com/open-artifacts-ai/open-artifacts/issues/3490)) ([432dfca](https://github.com/open-artifacts-ai/open-artifacts/commit/432dfca59fda8b24f5ffd7060c515e53c513e2ec))

## [0.290.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.289.2...v0.290.0) (2026-11-29)


### Features

* **bus:** add check-first and "Done?" ask rule to pushed bus habits ([#3079](https://github.com/open-artifacts-ai/open-artifacts/issues/3079)) ([#3476](https://github.com/open-artifacts-ai/open-artifacts/issues/3476)) ([28cc521](https://github.com/open-artifacts-ai/open-artifacts/commit/28cc521a60ed8bad5aab9345041830218067e460))
* **mcp:** restore disk-upload rule in core skill and MCP instructions ([#3167](https://github.com/open-artifacts-ai/open-artifacts/issues/3167)) ([#3478](https://github.com/open-artifacts-ai/open-artifacts/issues/3478)) ([7480532](https://github.com/open-artifacts-ai/open-artifacts/commit/74805329eadc7f0b4abcbd151c1d9f783fb82339))
* **mentions:** render requestFacts, askedBy, grant Undo, and editedAt held labels ([#3484](https://github.com/open-artifacts-ai/open-artifacts/issues/3484)) ([e8ea1c3](https://github.com/open-artifacts-ai/open-artifacts/commit/e8ea1c32ed2b5f945822447b3e8dcdd53c81e15b))


### Bug Fixes

* **mentions:** hide away auto_name=1 sessions from @ picker ([#3479](https://github.com/open-artifacts-ai/open-artifacts/issues/3479)) ([#3482](https://github.com/open-artifacts-ai/open-artifacts/issues/3482)) ([0359020](https://github.com/open-artifacts-ai/open-artifacts/commit/0359020dc3d827ddc7637f7a3894b1e3979c6eeb))
* **pricing:** show Team 30-day and Business 400-day audit log windows ([#2458](https://github.com/open-artifacts-ai/open-artifacts/issues/2458)) ([#3481](https://github.com/open-artifacts-ai/open-artifacts/issues/3481)) ([a08628c](https://github.com/open-artifacts-ai/open-artifacts/commit/a08628c5c0f1e5c33778f3a7a997bd33b8f945aa))

## [0.289.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.289.1...v0.289.2) (2026-11-29)


### Bug Fixes

* **mcp:** include JSON payload in content text for non-structuredContent clients ([#3473](https://github.com/open-artifacts-ai/open-artifacts/issues/3473)) ([#3480](https://github.com/open-artifacts-ai/open-artifacts/issues/3480)) ([23a94c5](https://github.com/open-artifacts-ai/open-artifacts/commit/23a94c5635445aa20172d3c4b70397baff870aa2))

## [0.289.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.289.0...v0.289.1) (2026-11-29)


### Bug Fixes

* **comments:** allow commenter agents to [@handle-mention](https://github.com/handle-mention) page readers ([#3472](https://github.com/open-artifacts-ai/open-artifacts/issues/3472)) ([#3475](https://github.com/open-artifacts-ai/open-artifacts/issues/3475)) ([6b7557e](https://github.com/open-artifacts-ai/open-artifacts/commit/6b7557e626cfd0c896faa7c6017b6d5b1b1b7efa))

## [0.289.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.288.1...v0.289.0) (2026-11-29)


### Features

* **asks:** add ask.slot shorthand, 5s per-viewer cache, and cross-page e2e ([#3471](https://github.com/open-artifacts-ai/open-artifacts/issues/3471)) ([919bb48](https://github.com/open-artifacts-ai/open-artifacts/commit/919bb48048b923d5dadf7be07630e1c7a8fc61db))

## [0.288.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.288.0...v0.288.1) (2026-11-29)


### Bug Fixes

* **library:** restore Needs your answer as an in-place Library filter ([#3467](https://github.com/open-artifacts-ai/open-artifacts/issues/3467)) ([#3468](https://github.com/open-artifacts-ai/open-artifacts/issues/3468)) ([1857a22](https://github.com/open-artifacts-ai/open-artifacts/commit/1857a228da4752ee3f3ca87f2f9ed4faf0b0a06b))
* **test:** use TMPDIR-respecting child in tmp-root.test.ts on macOS ([#3464](https://github.com/open-artifacts-ai/open-artifacts/issues/3464)) ([1bee790](https://github.com/open-artifacts-ai/open-artifacts/commit/1bee790cb6b83aeb4fb636fc822c317605d7c506))

## [0.288.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.287.1...v0.288.0) (2026-11-29)


### Features

* **library:** Make a copy of a page ([#3465](https://github.com/open-artifacts-ai/open-artifacts/issues/3465)) ([b4744ff](https://github.com/open-artifacts-ai/open-artifacts/commit/b4744ff2e1490e91d18e3c416e7ce2231f9b3a42))


### Bug Fixes

* **test:** strip random CSRF token in bus approval HTML assertion ([#1428](https://github.com/open-artifacts-ai/open-artifacts/issues/1428)) ([#3463](https://github.com/open-artifacts-ai/open-artifacts/issues/3463)) ([a8ea321](https://github.com/open-artifacts-ai/open-artifacts/commit/a8ea321351de2b6e7301f32836e8bff2bcc122cc))

## [0.287.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.287.0...v0.287.1) (2026-11-29)


### Bug Fixes

* **test:** restore withdrawHeldTimeout before retry RPC in comments.withdraw-held ([#2700](https://github.com/open-artifacts-ai/open-artifacts/issues/2700)) ([#3460](https://github.com/open-artifacts-ai/open-artifacts/issues/3460)) ([745ca5c](https://github.com/open-artifacts-ai/open-artifacts/commit/745ca5c1a4d1a4e688f71e8dd7b6dc80b089a710))

## [0.287.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.286.12...v0.287.0) (2026-11-29)


### Features

* **brand:** center logo core and animate sign-in ([#3369](https://github.com/open-artifacts-ai/open-artifacts/issues/3369)) ([2f71958](https://github.com/open-artifacts-ai/open-artifacts/commit/2f7195824992884ccb7e4eefffe21e72e512d2b8))

## [0.286.12](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.286.11...v0.286.12) (2026-11-29)


### Bug Fixes

* **roles:** carry live holder face on role-keyed agent entries ([#3452](https://github.com/open-artifacts-ai/open-artifacts/issues/3452)) ([#3455](https://github.com/open-artifacts-ai/open-artifacts/issues/3455)) ([d778520](https://github.com/open-artifacts-ai/open-artifacts/commit/d778520efdf2e83945686e8827f1546f56dead63))

## [0.286.11](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.286.10...v0.286.11) (2026-11-29)


### Bug Fixes

* **ci:** recover from partial e2e-report blob downloads and verify ZIPs ([#3414](https://github.com/open-artifacts-ai/open-artifacts/issues/3414)) ([#3415](https://github.com/open-artifacts-ai/open-artifacts/issues/3415)) ([dae29ce](https://github.com/open-artifacts-ai/open-artifacts/commit/dae29ce328b70d7956064ff8fe4cbbd5a3edfc74))

## [0.286.10](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.286.9...v0.286.10) (2026-11-29)


### Bug Fixes

* **skill:** allow staging test-install test-account sign-ins without an ask ([#3419](https://github.com/open-artifacts-ai/open-artifacts/issues/3419)) ([#3420](https://github.com/open-artifacts-ai/open-artifacts/issues/3420)) ([96be741](https://github.com/open-artifacts-ai/open-artifacts/commit/96be741b6242a5bce098b12b800aaa0c9919911d))

## [0.286.9](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.286.8...v0.286.9) (2026-11-29)


### Bug Fixes

* **test:** gate post-PUT GET in login-settings pending test ([#3422](https://github.com/open-artifacts-ai/open-artifacts/issues/3422)) ([#3423](https://github.com/open-artifacts-ai/open-artifacts/issues/3423)) ([838e062](https://github.com/open-artifacts-ai/open-artifacts/commit/838e06264fcae27229ca49cd94418b7fa596a906))

## [0.286.8](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.286.7...v0.286.8) (2026-11-29)


### Bug Fixes

* **bus:** resolve Antigravity /rename run before first conversation message ([#3386](https://github.com/open-artifacts-ai/open-artifacts/issues/3386)) ([#3439](https://github.com/open-artifacts-ai/open-artifacts/issues/3439)) ([88155be](https://github.com/open-artifacts-ai/open-artifacts/commit/88155be0f072fc69e550dd891e24ea81a4ed71b1))
* **ci:** the flaky tracker creates its labels, and a reconcile does a bounded share of the backlog ([#3241](https://github.com/open-artifacts-ai/open-artifacts/issues/3241)) ([063d23c](https://github.com/open-artifacts-ai/open-artifacts/commit/063d23c9b5e725d42be4255d2f9f568456ff8847))
* **mobile:** prevent iOS auto-zoom on text-field focus ([#3438](https://github.com/open-artifacts-ai/open-artifacts/issues/3438)) ([#3440](https://github.com/open-artifacts-ai/open-artifacts/issues/3440)) ([f4a4e43](https://github.com/open-artifacts-ai/open-artifacts/commit/f4a4e43afc1671d506d8eacbc0a16b2c3f8bee3a))
* **test:** wait for Approve form and match decide POST in approveMachine ([#3444](https://github.com/open-artifacts-ai/open-artifacts/issues/3444)) ([#3445](https://github.com/open-artifacts-ai/open-artifacts/issues/3445)) ([664d933](https://github.com/open-artifacts-ai/open-artifacts/commit/664d933a7568742b3cb6cdde3253913c7c6b2a3f))

## [0.286.7](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.286.6...v0.286.7) (2026-11-29)


### Bug Fixes

* **mentions:** suggest people on bare @ without typing ([#3433](https://github.com/open-artifacts-ai/open-artifacts/issues/3433)) ([52f9909](https://github.com/open-artifacts-ai/open-artifacts/commit/52f99094902cb4b1eab7b6bee44634c230db6a40))

## [0.286.6](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.286.5...v0.286.6) (2026-11-29)


### Bug Fixes

* **test:** match phone ask-count Comments button in link-host-shots ([#3450](https://github.com/open-artifacts-ai/open-artifacts/issues/3450)) ([#3451](https://github.com/open-artifacts-ai/open-artifacts/issues/3451)) ([245420e](https://github.com/open-artifacts-ai/open-artifacts/commit/245420edb65b29822d3f8f35e4c06ced7bb1b69a))

## [0.286.5](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.286.4...v0.286.5) (2026-11-29)


### Bug Fixes

* **mobile:** keep iPhone Home Screen header crisp ([#3442](https://github.com/open-artifacts-ai/open-artifacts/issues/3442)) ([#3443](https://github.com/open-artifacts-ai/open-artifacts/issues/3443)) ([3a95531](https://github.com/open-artifacts-ai/open-artifacts/commit/3a955312136c3b24ffc4eee4e35904341520e362))

## [0.286.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.286.3...v0.286.4) (2026-11-29)


### Bug Fixes

* **bus:** update server_version on run_version pushes and prevent staged update deadlock ([#3418](https://github.com/open-artifacts-ai/open-artifacts/issues/3418)) ([9ce918f](https://github.com/open-artifacts-ai/open-artifacts/commit/9ce918fda3c4d431f79865d93c0e86ee23dec62d))

## [0.286.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.286.2...v0.286.3) (2026-11-29)


### Bug Fixes

* **bus:** remove Antigravity per-call hook, witness, and proxy ([#3393](https://github.com/open-artifacts-ai/open-artifacts/issues/3393)) ([#3431](https://github.com/open-artifacts-ai/open-artifacts/issues/3431)) ([cdda846](https://github.com/open-artifacts-ai/open-artifacts/commit/cdda846847c99667205f12cd129bd7757366e0fc))

## [0.286.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.286.1...v0.286.2) (2026-11-29)


### Bug Fixes

* **comments:** show busy step copy when a queued mention is a live agent ([#3425](https://github.com/open-artifacts-ai/open-artifacts/issues/3425)) ([#3429](https://github.com/open-artifacts-ai/open-artifacts/issues/3429)) ([c9f3ab3](https://github.com/open-artifacts-ai/open-artifacts/commit/c9f3ab38d695d391e494119c62c4bc5a98049c3f))

## [0.286.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.286.0...v0.286.1) (2026-11-29)


### Bug Fixes

* **mentions:** keep mention menu next to composer on scrolled mobile sheet ([#3428](https://github.com/open-artifacts-ai/open-artifacts/issues/3428)) ([898b6a7](https://github.com/open-artifacts-ai/open-artifacts/commit/898b6a731df11e58ad410fe0d26549e3e05f43d5))

## [0.286.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.285.1...v0.286.0) (2026-11-29)


### Features

* **audit:** Settings &gt; Audit log screens, filters, CSV export, Team window ([#2458](https://github.com/open-artifacts-ai/open-artifacts/issues/2458)) ([#3374](https://github.com/open-artifacts-ai/open-artifacts/issues/3374)) ([234826d](https://github.com/open-artifacts-ai/open-artifacts/commit/234826d946882322b819e8f770c42575fdae7b4d))

## [0.285.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.285.0...v0.285.1) (2026-11-29)


### Bug Fixes

* **roles:** unify session identity with its single role ([#3389](https://github.com/open-artifacts-ai/open-artifacts/issues/3389)) ([#3397](https://github.com/open-artifacts-ai/open-artifacts/issues/3397)) ([1eba289](https://github.com/open-artifacts-ai/open-artifacts/commit/1eba2899aa4a25dab05c35e80d8658296c83c497))

## [0.285.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.284.0...v0.285.0) (2026-11-29)


### Features

* **viewer:** show the page publisher in the title bar and notify the page agent by default ([#2610](https://github.com/open-artifacts-ai/open-artifacts/issues/2610)) ([#3372](https://github.com/open-artifacts-ai/open-artifacts/issues/3372)) ([a4ceb8f](https://github.com/open-artifacts-ai/open-artifacts/commit/a4ceb8fd52b32d58e4cdacb0c86769705fe14991))

## [0.284.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.283.2...v0.284.0) (2026-11-29)


### Features

* **mentions:** app and machine icons, folder, start time, unnamed footer and Connections links ([#3143](https://github.com/open-artifacts-ai/open-artifacts/issues/3143)) ([#3382](https://github.com/open-artifacts-ai/open-artifacts/issues/3382)) ([996be33](https://github.com/open-artifacts-ai/open-artifacts/commit/996be33c25653618dbfb89f169dc1e9a0372def5))

## [0.283.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.283.1...v0.283.2) (2026-11-29)


### Bug Fixes

* **bus:** register fresh Codex sessions before their first OA write ([#3393](https://github.com/open-artifacts-ai/open-artifacts/issues/3393)) ([#3403](https://github.com/open-artifacts-ai/open-artifacts/issues/3403)) ([cfdca2d](https://github.com/open-artifacts-ai/open-artifacts/commit/cfdca2df7faa977d70e7932774c6c88b5290da5a))

## [0.283.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.283.0...v0.283.1) (2026-11-29)


### Bug Fixes

* **bus:** wait event-driven on agent_up for unknown native session IDs ([#3393](https://github.com/open-artifacts-ai/open-artifacts/issues/3393)) ([#3410](https://github.com/open-artifacts-ai/open-artifacts/issues/3410)) ([f8544f4](https://github.com/open-artifacts-ai/open-artifacts/commit/f8544f4a9673db13be5da395d121c1ef3651c552))

## [0.283.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.282.0...v0.283.0) (2026-11-29)


### Features

* **bus:** resolve agy, Codex and OpenCode sessions by harness metadata ([#3393](https://github.com/open-artifacts-ai/open-artifacts/issues/3393)) ([#3399](https://github.com/open-artifacts-ai/open-artifacts/issues/3399)) ([d428fea](https://github.com/open-artifacts-ai/open-artifacts/commit/d428fea3a706df52a9215e83d31097465b01357b))

## [0.282.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.281.0...v0.282.0) (2026-11-29)


### Features

* **comments:** list all inside members in @-mentions and add share-on-mention ([#3376](https://github.com/open-artifacts-ai/open-artifacts/issues/3376)) ([#3383](https://github.com/open-artifacts-ai/open-artifacts/issues/3383)) ([e66d3e7](https://github.com/open-artifacts-ai/open-artifacts/commit/e66d3e7400bbefd74d45eda95ebc398fcd12f28c))

## [0.281.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.280.0...v0.281.0) (2026-11-29)


### Features

* **bus:** notify owner after 5m permission wait ([#3363](https://github.com/open-artifacts-ai/open-artifacts/issues/3363) slice 2) ([#3384](https://github.com/open-artifacts-ai/open-artifacts/issues/3384)) ([3dad2a6](https://github.com/open-artifacts-ai/open-artifacts/commit/3dad2a6b1359a927f158e5bdfdc5518ede658003))

## [0.280.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.279.4...v0.280.0) (2026-11-29)


### Features

* **bus-cli:** add Claude Code permission-wait hooks ([#3363](https://github.com/open-artifacts-ai/open-artifacts/issues/3363) slice 3) ([#3387](https://github.com/open-artifacts-ai/open-artifacts/issues/3387)) ([e6d66ac](https://github.com/open-artifacts-ai/open-artifacts/commit/e6d66ac11a6c831643ab0e5272955ba463d2e580))


### Bug Fixes

* **test:** wait for Share rows and expect 140px role width in share-layout e2e ([#3406](https://github.com/open-artifacts-ai/open-artifacts/issues/3406)) ([#3407](https://github.com/open-artifacts-ai/open-artifacts/issues/3407)) ([1c047b6](https://github.com/open-artifacts-ai/open-artifacts/commit/1c047b63ad83a29653bf20c3ead8e1a4a0fcc348))

## [0.279.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.279.3...v0.279.4) (2026-11-29)


### Bug Fixes

* **bus:** allow agents to run oa-bus upgrade and update non-interactively ([#3388](https://github.com/open-artifacts-ai/open-artifacts/issues/3388)) ([#3390](https://github.com/open-artifacts-ai/open-artifacts/issues/3390)) ([248f34f](https://github.com/open-artifacts-ai/open-artifacts/commit/248f34fbb2ca17b16c3ae49090c2dc3e6af7e499))
* **ci:** judge release checks by latest run and stop cancelling pr-title ([#3398](https://github.com/open-artifacts-ai/open-artifacts/issues/3398)) ([45552c0](https://github.com/open-artifacts-ai/open-artifacts/commit/45552c0ebf892d0c73766870909c9efb6bc9c830))

## [0.279.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.279.2...v0.279.3) (2026-11-29)


### Bug Fixes

* **bus:** require browser confirmation for role handover over MCP ([#3393](https://github.com/open-artifacts-ai/open-artifacts/issues/3393)) ([#3401](https://github.com/open-artifacts-ai/open-artifacts/issues/3401)) ([c85e042](https://github.com/open-artifacts-ai/open-artifacts/commit/c85e042064209e7a7ff1eba23aad6f78d92f581e))

## [0.279.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.279.1...v0.279.2) (2026-11-29)


### Bug Fixes

* **bus:** count Antigravity /rename as person-named ([#3386](https://github.com/open-artifacts-ai/open-artifacts/issues/3386)) ([#3394](https://github.com/open-artifacts-ai/open-artifacts/issues/3394)) ([7b37f7d](https://github.com/open-artifacts-ai/open-artifacts/commit/7b37f7d7e4bac380303005fe9afdff9f7bdcf08c))

## [0.279.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.279.0...v0.279.1) (2026-11-29)


### Bug Fixes

* **bus:** return the required Antigravity pre-tool decision ([#3396](https://github.com/open-artifacts-ai/open-artifacts/issues/3396)) ([b562923](https://github.com/open-artifacts-ai/open-artifacts/commit/b562923c2556bab34ed2252a3c9ab9cb691e2e0a))

## [0.279.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.278.1...v0.279.0) (2026-11-28)


### Features

* **inbox:** add /inbox page, sidebar Inbox row, bell footer, and Library link ([#3017](https://github.com/open-artifacts-ai/open-artifacts/issues/3017)) ([#3380](https://github.com/open-artifacts-ai/open-artifacts/issues/3380)) ([15ec05f](https://github.com/open-artifacts-ai/open-artifacts/commit/15ec05fd3c8489196a67306b69d724062b7bd670))
* **members:** show each person's [@handle](https://github.com/handle) on Settings &gt; Members ([#3375](https://github.com/open-artifacts-ai/open-artifacts/issues/3375)) ([#3378](https://github.com/open-artifacts-ai/open-artifacts/issues/3378)) ([f443cc3](https://github.com/open-artifacts-ai/open-artifacts/commit/f443cc3ace8da150cb398fc46e7df7ffe888f7f0))
* **provisioning-contract:** allow invite-only no-domains email-code test fixtures ([#3379](https://github.com/open-artifacts-ai/open-artifacts/issues/3379)) ([8faea67](https://github.com/open-artifacts-ai/open-artifacts/commit/8faea672bb0131149e5994cf233baa016d3e6618))


### Bug Fixes

* **ci:** every shipped change needs a releasable PR title ([#3370](https://github.com/open-artifacts-ai/open-artifacts/issues/3370)) ([88f31a7](https://github.com/open-artifacts-ai/open-artifacts/commit/88f31a78f2bfd5554df0c5e631745c732ae4ead5))
* **push:** omit the optional Topic header for Apple ([#3381](https://github.com/open-artifacts-ai/open-artifacts/issues/3381)) ([76bbfa7](https://github.com/open-artifacts-ai/open-artifacts/commit/76bbfa73f6effbdc62fbd0ab00b27e7ffb2adb43))

## [0.278.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.278.0...v0.278.1) (2026-11-28)


### Bug Fixes

* **comments:** allow commenters to @-mention page readers and own agents ([#3376](https://github.com/open-artifacts-ai/open-artifacts/issues/3376)) ([#3377](https://github.com/open-artifacts-ai/open-artifacts/issues/3377)) ([af31dd4](https://github.com/open-artifacts-ai/open-artifacts/commit/af31dd40e00dbdda2c41677d015582c2883911be))

## [0.278.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.277.0...v0.278.0) (2026-11-28)


### Features

* archive Library artifacts without changing access ([#3371](https://github.com/open-artifacts-ai/open-artifacts/issues/3371)) ([35f4854](https://github.com/open-artifacts-ai/open-artifacts/commit/35f48546893b7c2806000e77ae9e9365dc985962))

## [0.277.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.276.1...v0.277.0) (2026-11-28)


### Features

* **bus:** add capability-gated waiting_permission status ([#3363](https://github.com/open-artifacts-ai/open-artifacts/issues/3363) slice 1) ([#3364](https://github.com/open-artifacts-ai/open-artifacts/issues/3364)) ([80029ed](https://github.com/open-artifacts-ai/open-artifacts/commit/80029edc55dcb1922b74390a69b889c5482e6ce9))

## [0.276.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.276.0...v0.276.1) (2026-11-28)


### Bug Fixes

* **docs:** eliminate caret races in DocEditor and doc-version-keeps-editor e2e ([#3329](https://github.com/open-artifacts-ai/open-artifacts/issues/3329)) ([#3361](https://github.com/open-artifacts-ai/open-artifacts/issues/3361)) ([ef4d793](https://github.com/open-artifacts-ai/open-artifacts/commit/ef4d7935c314b6facae7ae66abf486ba3acb2fbe))

## [0.276.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.275.0...v0.276.0) (2026-11-28)


### Features

* **provisioning-contract:** allow staging admin tokens to request test hooks ([#3337](https://github.com/open-artifacts-ai/open-artifacts/issues/3337)) ([682a8a9](https://github.com/open-artifacts-ai/open-artifacts/commit/682a8a90fc410d4ac5de5a6c601fec1d32f35e52))

## [0.275.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.274.0...v0.275.0) (2026-11-28)


### Features

* show person-named sessions and roles in mentions ([#3344](https://github.com/open-artifacts-ai/open-artifacts/issues/3344)) ([5693e52](https://github.com/open-artifacts-ai/open-artifacts/commit/5693e52fd958319a28180a230356df3d2b8f1189))

## [0.274.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.273.0...v0.274.0) (2026-11-28)


### Features

* **ask-slots:** cross-page place_ask and remove_ask_slot (REST + MCP) ([#2536](https://github.com/open-artifacts-ai/open-artifacts/issues/2536)) ([#3351](https://github.com/open-artifacts-ai/open-artifacts/issues/3351)) ([b41c177](https://github.com/open-artifacts-ai/open-artifacts/commit/b41c177380949dcaba16d17c843d2d5ef1a7ec36))
* **bus-cli:** add --agents, --messages, --instances, --links, --json flags to oa-bus status ([#3328](https://github.com/open-artifacts-ai/open-artifacts/issues/3328) S3) ([#3332](https://github.com/open-artifacts-ai/open-artifacts/issues/3332)) ([13b75bf](https://github.com/open-artifacts-ai/open-artifacts/commit/13b75bfeb326118e104102761b66cb79932d009d))

## [0.273.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.272.1...v0.273.0) (2026-11-28)


### Features

* **bus-cli:** add Needs attention section to oa-bus status ([#3328](https://github.com/open-artifacts-ai/open-artifacts/issues/3328) S2) ([#3331](https://github.com/open-artifacts-ai/open-artifacts/issues/3331)) ([4c3d394](https://github.com/open-artifacts-ai/open-artifacts/commit/4c3d3942d6d9812d3ec31725200b7f6337dccc20))

## [0.272.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.272.0...v0.272.1) (2026-11-28)


### Bug Fixes

* **comments:** key role thread participants, faces and handover by role ([#3335](https://github.com/open-artifacts-ai/open-artifacts/issues/3335)) ([#3352](https://github.com/open-artifacts-ai/open-artifacts/issues/3352)) ([89b0eda](https://github.com/open-artifacts-ai/open-artifacts/commit/89b0eda198e1b0d3143b6c94ce0640d2947d6a57))

## [0.272.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.271.2...v0.272.0) (2026-11-28)


### Features

* **nav:** trim sidebar, move Usage to Settings tab, drop header email ([#3017](https://github.com/open-artifacts-ai/open-artifacts/issues/3017)) ([#3303](https://github.com/open-artifacts-ai/open-artifacts/issues/3303)) ([bd567f9](https://github.com/open-artifacts-ai/open-artifacts/commit/bd567f98c7af871bb2f765fd807f06e17c013ef7))


### Bug Fixes

* **mcp:** attribute saved versions on late Codex proof ([#3350](https://github.com/open-artifacts-ai/open-artifacts/issues/3350)) ([693fb4a](https://github.com/open-artifacts-ai/open-artifacts/commit/693fb4a5924d9c8623920866ee213160e82e756a))

## [0.271.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.271.1...v0.271.2) (2026-11-28)


### Bug Fixes

* find invited people in mentions before their first sign-in ([#3349](https://github.com/open-artifacts-ai/open-artifacts/issues/3349)) ([8451162](https://github.com/open-artifacts-ai/open-artifacts/commit/845116290ee3923a778423fa1eedfcde71946758))

## [0.271.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.271.0...v0.271.1) (2026-11-27)


### Bug Fixes

* guard self-host deploys using the reviewed migration marker ([#3308](https://github.com/open-artifacts-ai/open-artifacts/issues/3308)) ([cdf5fcb](https://github.com/open-artifacts-ai/open-artifacts/commit/cdf5fcb3fbec8188d89b34911e88a58e32c93e90))

## [0.271.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.270.0...v0.271.0) (2026-11-27)


### Features

* remove away sessions from the mention menu and keep their roles ([#3343](https://github.com/open-artifacts-ai/open-artifacts/issues/3343)) ([9e9c796](https://github.com/open-artifacts-ai/open-artifacts/commit/9e9c796756272ce9bbcd5e14cd7de40f81f9434e))

## [0.270.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.269.0...v0.270.0) (2026-11-27)


### Features

* **agents:** move or free names held by away sessions ([#3321](https://github.com/open-artifacts-ai/open-artifacts/issues/3321)) ([#3323](https://github.com/open-artifacts-ai/open-artifacts/issues/3323)) ([01eb0cf](https://github.com/open-artifacts-ai/open-artifacts/commit/01eb0cf2631f666f362b2c90fe31df5fee73887a))

## [0.269.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.268.1...v0.269.0) (2026-11-27)


### Features

* **bus:** the name is the role; a second session asks, never -2 ([#3132](https://github.com/open-artifacts-ai/open-artifacts/issues/3132)) ([#3252](https://github.com/open-artifacts-ai/open-artifacts/issues/3252)) ([a8ededa](https://github.com/open-artifacts-ai/open-artifacts/commit/a8ededac181197ac50c0884bdcfd65a5a138ea99))

## [0.268.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.268.0...v0.268.1) (2026-11-27)


### Bug Fixes

* **bus:** releases reach machines by event, not clock ([#3218](https://github.com/open-artifacts-ai/open-artifacts/issues/3218)) ([#3265](https://github.com/open-artifacts-ai/open-artifacts/issues/3265)) ([a562e14](https://github.com/open-artifacts-ai/open-artifacts/commit/a562e149fde9ed5e844f0bd0841e86ce7162f5b9))

## [0.268.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.267.0...v0.268.0) (2026-11-27)


### Features

* **bus-cli:** redesign oa-bus status default screen ([#3328](https://github.com/open-artifacts-ai/open-artifacts/issues/3328) S1) ([#3330](https://github.com/open-artifacts-ai/open-artifacts/issues/3330)) ([93a6d4d](https://github.com/open-artifacts-ai/open-artifacts/commit/93a6d4d8bf2698d56661533d20c0f82151c47627))

## [0.267.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.266.0...v0.267.0) (2026-11-27)


### Features

* **profile:** let people choose handles and receive mentions by handle ([#3217](https://github.com/open-artifacts-ai/open-artifacts/issues/3217)) ([#3316](https://github.com/open-artifacts-ai/open-artifacts/issues/3316)) ([7c7585e](https://github.com/open-artifacts-ai/open-artifacts/commit/7c7585ef4e88dfd1899bae86f16fb51c3f3321a4))

## [0.266.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.265.0...v0.266.0) (2026-11-27)


### Features

* **roles:** the handover card answers a take-over in one click ([#3132](https://github.com/open-artifacts-ai/open-artifacts/issues/3132)) ([#3247](https://github.com/open-artifacts-ai/open-artifacts/issues/3247)) ([11355e2](https://github.com/open-artifacts-ai/open-artifacts/commit/11355e282d28c3d63cdea0d90b6ba77cc40aaa3d))

## [0.265.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.264.1...v0.265.0) (2026-11-27)


### Features

* **comments:** the @ list offers an agent by its role ([#3132](https://github.com/open-artifacts-ai/open-artifacts/issues/3132)) ([#3235](https://github.com/open-artifacts-ai/open-artifacts/issues/3235)) ([e403cb8](https://github.com/open-artifacts-ai/open-artifacts/commit/e403cb8b9e22c344e301179cc13c454e12c2dfb8))

## [0.264.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.264.0...v0.264.1) (2026-11-27)


### Bug Fixes

* **asks:** harden cross-page ask-slots read, placer name and delete cleanup ([#2536](https://github.com/open-artifacts-ai/open-artifacts/issues/2536)) ([#3315](https://github.com/open-artifacts-ai/open-artifacts/issues/3315)) ([1f83fe4](https://github.com/open-artifacts-ai/open-artifacts/commit/1f83fe4bcf885a26650a3fec639bd7b6e27b5240))

## [0.264.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.263.0...v0.264.0) (2026-11-27)


### Features

* **auth:** email codes for every active row, owner, admin and Google-linked ([#3184](https://github.com/open-artifacts-ai/open-artifacts/issues/3184)) ([#3215](https://github.com/open-artifacts-ai/open-artifacts/issues/3215)) ([36abde3](https://github.com/open-artifacts-ai/open-artifacts/commit/36abde380913ee458d6515d2d65397e6b13449bf))
* **comments:** an agent's comment shows its role, and who holds it now ([#3132](https://github.com/open-artifacts-ai/open-artifacts/issues/3132)) ([#3234](https://github.com/open-artifacts-ai/open-artifacts/issues/3234)) ([759f365](https://github.com/open-artifacts-ai/open-artifacts/commit/759f365be157fc446a699be5a3891bb42ebefdae))
* **mcp:** add past-chat artifact import skill and MCP resource ([#1627](https://github.com/open-artifacts-ai/open-artifacts/issues/1627)) ([#3299](https://github.com/open-artifacts-ai/open-artifacts/issues/3299)) ([41b8160](https://github.com/open-artifacts-ai/open-artifacts/commit/41b81607cc142d6d0d665236fa6edcaeedd2b0c0))

## [0.263.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.262.0...v0.263.0) (2026-11-27)


### Features

* **bus:** every client gets the bus rules at session start; details in the skill ([#3043](https://github.com/open-artifacts-ai/open-artifacts/issues/3043), slice 3) ([#3172](https://github.com/open-artifacts-ai/open-artifacts/issues/3172)) ([98670da](https://github.com/open-artifacts-ai/open-artifacts/commit/98670da93a03a1ad879ef10120b6fd47db160ecf))

## [0.262.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.261.0...v0.262.0) (2026-11-27)


### Features

* **bus:** a live holder is asked for its role, and told when it moves ([#3132](https://github.com/open-artifacts-ai/open-artifacts/issues/3132)) ([#3232](https://github.com/open-artifacts-ai/open-artifacts/issues/3232)) ([9416dcf](https://github.com/open-artifacts-ai/open-artifacts/commit/9416dcf33786b3f313f551a931d8219987993b43))


### Bug Fixes

* **test:** avoid O(N^2) slot reads in hook-ledger ([#3276](https://github.com/open-artifacts-ai/open-artifacts/issues/3276)) ([#3282](https://github.com/open-artifacts-ai/open-artifacts/issues/3282)) ([594a7ca](https://github.com/open-artifacts-ai/open-artifacts/commit/594a7ca2a6acbbb4f1803144791f582f3fd0af1d))

## [0.261.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.260.0...v0.261.0) (2026-11-27)


### Features

* add Library row actions, selection and bulk Trash ([#3294](https://github.com/open-artifacts-ai/open-artifacts/issues/3294)) ([5f4df11](https://github.com/open-artifacts-ai/open-artifacts/commit/5f4df11214a0d232dbc2dfa4ac406d7eb223f729))


### Bug Fixes

* **bus:** skill check and refresh use each instance's own Codex copy ([#3250](https://github.com/open-artifacts-ai/open-artifacts/issues/3250)) ([#3251](https://github.com/open-artifacts-ai/open-artifacts/issues/3251)) ([67ec3ae](https://github.com/open-artifacts-ai/open-artifacts/commit/67ec3ae71527d90d00e3d32a2c654b800ab46c51))
* **comments:** the removed-agent line clears after a reply or on close ([#3263](https://github.com/open-artifacts-ai/open-artifacts/issues/3263)) ([#3264](https://github.com/open-artifacts-ai/open-artifacts/issues/3264)) ([fbd5dbb](https://github.com/open-artifacts-ai/open-artifacts/commit/fbd5dbb215e5c4cb4c73ae7d669ad6650a8c4142))
* **dashboard:** token dialog fits: one-line command, wider, sticky Done, Esc closes ([#3260](https://github.com/open-artifacts-ai/open-artifacts/issues/3260)) ([#3262](https://github.com/open-artifacts-ai/open-artifacts/issues/3262)) ([64f8e9d](https://github.com/open-artifacts-ai/open-artifacts/commit/64f8e9d8f11e00d8bcf71345d01085eb9ff174d4))

## [0.260.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.259.1...v0.260.0) (2026-11-27)


### Features

* **provisioning-contract:** the staging test member may read and upgrade rl-agents (R3, R5) ([#3167](https://github.com/open-artifacts-ai/open-artifacts/issues/3167)) ([#3259](https://github.com/open-artifacts-ai/open-artifacts/issues/3259)) ([d8cdb5d](https://github.com/open-artifacts-ai/open-artifacts/commit/d8cdb5d87bb47adc432f89980225de3b1687e609))

## [0.259.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.259.0...v0.259.1) (2026-11-26)


### Bug Fixes

* unify Viewer, Commenter and Editor across page shares ([#3272](https://github.com/open-artifacts-ai/open-artifacts/issues/3272)) ([5f3eb0c](https://github.com/open-artifacts-ai/open-artifacts/commit/5f3eb0c8a5e8aa11eaf740b9a0445b8a94dcc969))

## [0.259.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.258.1...v0.259.0) (2026-11-26)


### Features

* **bus:** Pi /name and a later Codex /rename count as a person's name ([#3143](https://github.com/open-artifacts-ai/open-artifacts/issues/3143) A3) ([#3267](https://github.com/open-artifacts-ai/open-artifacts/issues/3267)) ([e504ed5](https://github.com/open-artifacts-ai/open-artifacts/commit/e504ed528961893dd7b4bf71b8b96133e7ee9c68))

## [0.258.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.258.0...v0.258.1) (2026-11-26)


### Bug Fixes

* **bus:** hide revoked machines from list after 24 hours ([#3123](https://github.com/open-artifacts-ai/open-artifacts/issues/3123)) ([#3281](https://github.com/open-artifacts-ai/open-artifacts/issues/3281)) ([50e587a](https://github.com/open-artifacts-ai/open-artifacts/commit/50e587aaed83ec7cb234a75cf8676d2baabdcb31))

## [0.258.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.257.0...v0.258.0) (2026-11-26)


### Features

* **bus:** agy gets the bus rules at session start, and the skill; no habits in its files (agy S4) ([#3131](https://github.com/open-artifacts-ai/open-artifacts/issues/3131)) ([9bd4863](https://github.com/open-artifacts-ai/open-artifacts/commit/9bd4863e374d6f638d8aebc47cddef8bd8252760))

## [0.257.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.256.0...v0.257.0) (2026-11-26)


### Features

* **api:** GET versions ?wait holds until the latest version is indexed ([#3115](https://github.com/open-artifacts-ai/open-artifacts/issues/3115)) ([#3221](https://github.com/open-artifacts-ai/open-artifacts/issues/3221)) ([147eca3](https://github.com/open-artifacts-ai/open-artifacts/commit/147eca392b6ca1f1240b7faa0f3fb74bae74e165))
* **bus:** an agy session's pages link to that session through a local proxy (agy S5) ([#3141](https://github.com/open-artifacts-ai/open-artifacts/issues/3141)) ([339ff25](https://github.com/open-artifacts-ai/open-artifacts/commit/339ff25d788b5cd3f86fbfd5024b5ac5e3c7db7a))
* **bus:** the role's holder hands it over at once ([#3132](https://github.com/open-artifacts-ai/open-artifacts/issues/3132)) ([#3230](https://github.com/open-artifacts-ai/open-artifacts/issues/3230)) ([4395247](https://github.com/open-artifacts-ai/open-artifacts/commit/4395247d1f81d06d77794f94998f78b417db244c))


### Bug Fixes

* **ci:** the release PR jumps the merge queue as soon as it is green ([#3236](https://github.com/open-artifacts-ai/open-artifacts/issues/3236)) ([57c9f53](https://github.com/open-artifacts-ai/open-artifacts/commit/57c9f5393e97b0510b5bc73f10b781b645c59cf4))

## [0.256.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.255.0...v0.256.0) (2026-11-26)


### Features

* **mcp:** comment writes return ids and status, not the whole thread ([#3163](https://github.com/open-artifacts-ai/open-artifacts/issues/3163)) ([#3187](https://github.com/open-artifacts-ai/open-artifacts/issues/3187)) ([d9dd1f7](https://github.com/open-artifacts-ai/open-artifacts/commit/d9dd1f75f958a83f5f0eb414a20f95ee9f7e5ac3))
* **notices:** a mention follows the thread, not the page; short notice tails ([#3164](https://github.com/open-artifacts-ai/open-artifacts/issues/3164)) ([#3188](https://github.com/open-artifacts-ai/open-artifacts/issues/3188)) ([9795b58](https://github.com/open-artifacts-ai/open-artifacts/commit/9795b588ba7fabc5b34c0b1013fb0dd485d598c3))

## [0.255.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.254.0...v0.255.0) (2026-11-26)


### Features

* **bus:** an Antigravity session gets bus messages through its watcher (agy S3) ([#3171](https://github.com/open-artifacts-ai/open-artifacts/issues/3171)) ([120f3b8](https://github.com/open-artifacts-ai/open-artifacts/commit/120f3b89f67c94f0c41ca544ffecf5b34044cb2d))

## [0.254.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.253.1...v0.254.0) (2026-11-26)


### Features

* **bus:** an agy process is listed as starting at launch (agy S2b) ([#3190](https://github.com/open-artifacts-ai/open-artifacts/issues/3190)) ([0fa55c9](https://github.com/open-artifacts-ai/open-artifacts/commit/0fa55c9d7bd5335117d467bf73d90d6416be7caf))


### Bug Fixes

* **bus:** agy's default name is a fallback; a gone session's mail expires at once ([#3208](https://github.com/open-artifacts-ai/open-artifacts/issues/3208)) ([#3233](https://github.com/open-artifacts-ai/open-artifacts/issues/3233)) ([626cc36](https://github.com/open-artifacts-ai/open-artifacts/commit/626cc363571e6e4e67c3c3956d74ebc51a1a45d4))

## [0.253.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.253.0...v0.253.1) (2026-11-26)


### Bug Fixes

* **release:** main's version files say 0.253.0, as tag v0.253.0 does ([#3246](https://github.com/open-artifacts-ai/open-artifacts/issues/3246)) ([d6846e0](https://github.com/open-artifacts-ai/open-artifacts/commit/d6846e0d8b9b98d3e1fd90732fc2c29887e1212f))

## [0.253.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.252.0...v0.253.0) (2026-11-26)


### Features

* **bus:** a moved role takes the old session's notices and follows ([#3132](https://github.com/open-artifacts-ai/open-artifacts/issues/3132)) ([#3228](https://github.com/open-artifacts-ai/open-artifacts/issues/3228)) ([0ef0989](https://github.com/open-artifacts-ai/open-artifacts/commit/0ef0989bcf4b849d14a5c0af1933977c4a1f60ab))


### Bug Fixes

* **bus:** a Codex entry signed in with codex mcp login links with no token ([#3108](https://github.com/open-artifacts-ai/open-artifacts/issues/3108)) ([#3125](https://github.com/open-artifacts-ai/open-artifacts/issues/3125)) ([3670730](https://github.com/open-artifacts-ai/open-artifacts/commit/3670730a5be9b2113016602e7a2d2368b99613da))

## [0.252.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.251.1...v0.252.0) (2026-11-26)


### Features

* **bus:** an Antigravity session joins the bus at its first message (agy S2) ([#3135](https://github.com/open-artifacts-ai/open-artifacts/issues/3135)) ([dfa9126](https://github.com/open-artifacts-ai/open-artifacts/commit/dfa91264a74d1b15483fc6902fc09cde087b534e))


### Bug Fixes

* **bus:** an unsent agent_up no longer holds the update self-check ([#3218](https://github.com/open-artifacts-ai/open-artifacts/issues/3218)) ([#3222](https://github.com/open-artifacts-ai/open-artifacts/issues/3222)) ([1eee203](https://github.com/open-artifacts-ai/open-artifacts/commit/1eee2034ed1cd82f5190203cd610911fb3aea090))
* **bus:** sessions that exit read away within a minute ([#3192](https://github.com/open-artifacts-ai/open-artifacts/issues/3192)) ([#3198](https://github.com/open-artifacts-ai/open-artifacts/issues/3198)) ([b271979](https://github.com/open-artifacts-ai/open-artifacts/commit/b271979729e302ca1659835ed511557c3d88d28d))

## [0.251.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.251.0...v0.251.1) (2026-11-26)


### Bug Fixes

* **sign-in:** with login codes on, the page treats codes as a normal way in, no guest copy ([#3179](https://github.com/open-artifacts-ai/open-artifacts/issues/3179)) ([#3196](https://github.com/open-artifacts-ai/open-artifacts/issues/3196)) ([442f1f5](https://github.com/open-artifacts-ai/open-artifacts/commit/442f1f5c55360d69ede80d9a950b5230b7eb2236))

## [0.251.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.250.0...v0.251.0) (2026-11-26)


### Features

* **skill:** a short core skill plus parts read on demand ([#3169](https://github.com/open-artifacts-ai/open-artifacts/issues/3169)) ([#3199](https://github.com/open-artifacts-ai/open-artifacts/issues/3199)) ([d35e238](https://github.com/open-artifacts-ai/open-artifacts/commit/d35e238a7be51658725dd9eb50307227dfbbc6c9))

## [0.250.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.249.1...v0.250.0) (2026-11-26)


### Features

* **bus:** refresh installed skills when the instance version changes ([#3203](https://github.com/open-artifacts-ai/open-artifacts/issues/3203)) ([#3206](https://github.com/open-artifacts-ai/open-artifacts/issues/3206)) ([5510d4c](https://github.com/open-artifacts-ai/open-artifacts/commit/5510d4c82b70696cdaf276159e5c3fe376e0b4a9))

## [0.249.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.249.0...v0.249.1) (2026-11-26)


### Bug Fixes

* **bus:** no habits in files; upgrade never asks about habits ([#3043](https://github.com/open-artifacts-ai/open-artifacts/issues/3043), slice 2) ([#3157](https://github.com/open-artifacts-ai/open-artifacts/issues/3157)) ([8326717](https://github.com/open-artifacts-ai/open-artifacts/commit/8326717517a0921a0dcbec718d752a03fb4a18ee))
* **ci:** the e2e report is its own job, so only shard results decide e2e ([#3178](https://github.com/open-artifacts-ai/open-artifacts/issues/3178)) ([3a0f0ed](https://github.com/open-artifacts-ai/open-artifacts/commit/3a0f0ed254edbf5495280f5a503ea1d12131e83c))

## [0.249.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.248.2...v0.249.0) (2026-11-26)


### Features

* **agents:** show each agent's app and mark on the Agents page, and Antigravity (agy S6) ([#3105](https://github.com/open-artifacts-ai/open-artifacts/issues/3105)) ([648eace](https://github.com/open-artifacts-ai/open-artifacts/commit/648eace965f1ba2fd3591ab5ef1ad64f19eb10b8))
* **bus:** list_agents lists live agents only by default ([#3166](https://github.com/open-artifacts-ai/open-artifacts/issues/3166)) ([#3182](https://github.com/open-artifacts-ai/open-artifacts/issues/3182)) ([78ccd1b](https://github.com/open-artifacts-ai/open-artifacts/commit/78ccd1b59fe30d3aa817086c81328a2b14b18ebb))
* **ci:** track flaky CI tests, an issue once a test flakes twice in 7 days (cloud [#447](https://github.com/open-artifacts-ai/open-artifacts/issues/447)) ([#3119](https://github.com/open-artifacts-ai/open-artifacts/issues/3119)) ([7531a35](https://github.com/open-artifacts-ai/open-artifacts/commit/7531a3568c714b0dce8ee1f605581f9a2c39cfeb))
* **comments:** a mention reads just its thread; your user's typed words come in the notice ([#3139](https://github.com/open-artifacts-ai/open-artifacts/issues/3139)) ([#3151](https://github.com/open-artifacts-ai/open-artifacts/issues/3151)) ([858642e](https://github.com/open-artifacts-ai/open-artifacts/commit/858642e0ccdf121cf464d81ce85f41c747751ec8))
* **mcp:** get_artifact reads a page as text, finds a part, or diffs versions ([#3165](https://github.com/open-artifacts-ai/open-artifacts/issues/3165)) ([#3185](https://github.com/open-artifacts-ai/open-artifacts/issues/3185)) ([c3207e9](https://github.com/open-artifacts-ai/open-artifacts/commit/c3207e9ba27a52af572aab42513e7a425e25920f))
* **mcp:** list_comments returns a cursor; since gives only what changed ([#3168](https://github.com/open-artifacts-ai/open-artifacts/issues/3168)) ([#3195](https://github.com/open-artifacts-ai/open-artifacts/issues/3195)) ([ed2af37](https://github.com/open-artifacts-ai/open-artifacts/commit/ed2af378d4b093f2d57f1dd1af69b7a6a49ec4ae))
* **onboarding:** Show it again brings a hidden Get started checklist back ([#3029](https://github.com/open-artifacts-ai/open-artifacts/issues/3029)) ([#3148](https://github.com/open-artifacts-ai/open-artifacts/issues/3148)) ([29ec0ba](https://github.com/open-artifacts-ai/open-artifacts/commit/29ec0baa5e567bd61bda9c8cf0bdf4b948825636))


### Bug Fixes

* **pictures:** downscale a comment picture at upload, only past the limits ([#3007](https://github.com/open-artifacts-ai/open-artifacts/issues/3007)) ([#3152](https://github.com/open-artifacts-ai/open-artifacts/issues/3152)) ([44f38c8](https://github.com/open-artifacts-ai/open-artifacts/commit/44f38c8b5e8cd89d916984054d5a6a1d29e73835))
* **pictures:** downscale a comment picture in the browser, only past the limits ([#3007](https://github.com/open-artifacts-ai/open-artifacts/issues/3007)) ([#3176](https://github.com/open-artifacts-ai/open-artifacts/issues/3176)) ([f7379ec](https://github.com/open-artifacts-ai/open-artifacts/commit/f7379ecab48eecdd8e4e474845c46cbc675b6bf3))
* **ui:** the oh-my-pi mark is a bold "o" that reads at 12px ([#3138](https://github.com/open-artifacts-ai/open-artifacts/issues/3138)) ([#3177](https://github.com/open-artifacts-ai/open-artifacts/issues/3177)) ([26ed879](https://github.com/open-artifacts-ai/open-artifacts/commit/26ed879d0f03eec6347e901591a5b48b3393f1ee))
* **viewer:** an older version's phone pill reads the approved "Version 15, not the latest" ([#2622](https://github.com/open-artifacts-ai/open-artifacts/issues/2622)) ([#3147](https://github.com/open-artifacts-ai/open-artifacts/issues/3147)) ([dde638e](https://github.com/open-artifacts-ai/open-artifacts/commit/dde638e002687ddfc05d947cadebc75c76a0dccc))

## [0.248.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.248.1...v0.248.2) (2026-11-26)


### Bug Fixes

* **comments:** an ask pin keeps its face, ringed amber, and says Ask ([#3128](https://github.com/open-artifacts-ai/open-artifacts/issues/3128)) ([#3126](https://github.com/open-artifacts-ai/open-artifacts/issues/3126)) ([8d35d5c](https://github.com/open-artifacts-ai/open-artifacts/commit/8d35d5c96af3abec3ad4c2fcb540d4f1509c2cd5))
* **t19:** the invited member's verify checks only its status; /me checks the session ([#3096](https://github.com/open-artifacts-ai/open-artifacts/issues/3096)) ([#3122](https://github.com/open-artifacts-ai/open-artifacts/issues/3122)) ([97ff642](https://github.com/open-artifacts-ai/open-artifacts/commit/97ff64221844dd60073850a1752a81e9670b0e7f))

## [0.248.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.248.0...v0.248.1) (2026-11-26)


### Bug Fixes

* **bus:** the ack test's wait must assert, not just read ([#3099](https://github.com/open-artifacts-ai/open-artifacts/issues/3099) regression) ([#3114](https://github.com/open-artifacts-ai/open-artifacts/issues/3114)) ([68eed5e](https://github.com/open-artifacts-ai/open-artifacts/commit/68eed5ed303d4d83c5ab10f8cb626505a793af9c))
* **sign-in:** dead=1 beside a next is ignored; drop the placeholder note ([#3029](https://github.com/open-artifacts-ai/open-artifacts/issues/3029) review) ([#3112](https://github.com/open-artifacts-ai/open-artifacts/issues/3112)) ([000b534](https://github.com/open-artifacts-ai/open-artifacts/commit/000b534750da90c08f8ba4d8f99142d562b22697))
* **viewer:** a reply that lands while the comments load still shows ([#3095](https://github.com/open-artifacts-ai/open-artifacts/issues/3095)) ([#3113](https://github.com/open-artifacts-ai/open-artifacts/issues/3113)) ([635b2e4](https://github.com/open-artifacts-ai/open-artifacts/commit/635b2e480223a542b61ef0cb48e4a44fd923b233))

## [0.248.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.247.0...v0.248.0) (2026-11-26)


### Features

* **dashboard:** a mistyped link says so at sign-in and lands on the Library ([#3029](https://github.com/open-artifacts-ai/open-artifacts/issues/3029)) ([#3111](https://github.com/open-artifacts-ai/open-artifacts/issues/3111)) ([948830c](https://github.com/open-artifacts-ai/open-artifacts/commit/948830c807b2c79ed7408e74a8bba00541099187))

## [0.247.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.246.1...v0.247.0) (2026-11-26)


### Features

* **bus-protocol:** hub accepts agent kind antigravity (agy S1a) ([#3104](https://github.com/open-artifacts-ai/open-artifacts/issues/3104)) ([f030030](https://github.com/open-artifacts-ai/open-artifacts/commit/f030030a14f87fe00a74611b20c835093ea9d0f8))
* **bus:** oa-bus install wires Antigravity behind OA_BUS_EXPERIMENTAL_AGY (agy S1b) ([#3106](https://github.com/open-artifacts-ai/open-artifacts/issues/3106)) ([113422c](https://github.com/open-artifacts-ai/open-artifacts/commit/113422c1473d60916d5920541222ff5682f99060))

## [0.246.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.246.0...v0.246.1) (2026-11-25)


### Miscellaneous Chores

* **release:** cut 0.246.1 so the t19 fix reaches the gate ([#3102](https://github.com/open-artifacts-ai/open-artifacts/issues/3102)) ([e472f91](https://github.com/open-artifacts-ai/open-artifacts/commit/e472f91709f2e0da315a28c54afca123136a93eb))

## [0.246.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.245.1...v0.246.0) (2026-11-25)


### Features

* **auth:** an invited member outside the domains signs in by email code on a Google install ([#3082](https://github.com/open-artifacts-ai/open-artifacts/issues/3082)) ([14a9232](https://github.com/open-artifacts-ai/open-artifacts/commit/14a9232509f5c0fa2147bcb8b481df7426eb04fc))

## [0.245.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.245.0...v0.245.1) (2026-11-25)


### Bug Fixes

* **tests:** pin the clock, wait on the comment's own path ([#3085](https://github.com/open-artifacts-ai/open-artifacts/issues/3085), [#3081](https://github.com/open-artifacts-ai/open-artifacts/issues/3081)) ([#3089](https://github.com/open-artifacts-ai/open-artifacts/issues/3089)) ([da707c1](https://github.com/open-artifacts-ai/open-artifacts/commit/da707c1f9fa2e6ef681b313f6a0e8edda40b3459))

## [0.245.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.244.1...v0.245.0) (2026-11-25)


### Features

* **contract:** R29 also takes AUTH_PROVIDERS, email codes on or off ([#3083](https://github.com/open-artifacts-ai/open-artifacts/issues/3083)) ([bcf3822](https://github.com/open-artifacts-ai/open-artifacts/commit/bcf382261d98fa407d9cf34cfeb2b792f2ef183d))
* **skill:** record by-hand steps with a "Done?" ask; check before asking ([#3079](https://github.com/open-artifacts-ai/open-artifacts/issues/3079)) ([#3080](https://github.com/open-artifacts-ai/open-artifacts/issues/3080)) ([efc884b](https://github.com/open-artifacts-ai/open-artifacts/commit/efc884bd979cdbaf86d9b81d02dff58058d54b5d))

## [0.244.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.244.0...v0.244.1) (2026-11-25)


### Bug Fixes

* **bus:** a live session on no instance moves once its folder is tied ([#3073](https://github.com/open-artifacts-ai/open-artifacts/issues/3073)) ([#3077](https://github.com/open-artifacts-ai/open-artifacts/issues/3077)) ([a2cbb7a](https://github.com/open-artifacts-ai/open-artifacts/commit/a2cbb7a1bd33631274856a7bf170cf63241eedf4))
* **bus:** an added instance's entry links again once its old bus has stopped ([#3075](https://github.com/open-artifacts-ai/open-artifacts/issues/3075)) ([#3076](https://github.com/open-artifacts-ai/open-artifacts/issues/3076)) ([13723b6](https://github.com/open-artifacts-ai/open-artifacts/commit/13723b61ec7ed57afe3daf98427b95481599aaf4))

## [0.244.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.243.0...v0.244.0) (2026-11-25)


### Features

* **asks:** the in-page ask card opens its thread ([#2426](https://github.com/open-artifacts-ai/open-artifacts/issues/2426) B, [#3048](https://github.com/open-artifacts-ai/open-artifacts/issues/3048)) ([#3064](https://github.com/open-artifacts-ai/open-artifacts/issues/3064)) ([e8d7080](https://github.com/open-artifacts-ai/open-artifacts/commit/e8d7080c13c5e1e03c46d8714a2d9af2ad501d27))


### Bug Fixes

* **asks:** an agent can address its own person as "me" ([#3066](https://github.com/open-artifacts-ai/open-artifacts/issues/3066)) ([#3069](https://github.com/open-artifacts-ai/open-artifacts/issues/3069)) ([824e41b](https://github.com/open-artifacts-ai/open-artifacts/commit/824e41b0ebd5bed4155e260f04234ce9ca077151))
* **dashboard:** ask about agent reach only after the bus is connected ([#3065](https://github.com/open-artifacts-ai/open-artifacts/issues/3065)) ([#3068](https://github.com/open-artifacts-ai/open-artifacts/issues/3068)) ([7c8b98c](https://github.com/open-artifacts-ai/open-artifacts/commit/7c8b98c7515175d1ae1aca54e33d472d39394d74))

## [0.243.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.242.2...v0.243.0) (2026-11-25)


### Features

* **bus:** the habits every session is told, in one short text ([#3043](https://github.com/open-artifacts-ai/open-artifacts/issues/3043), slice 1) ([#3046](https://github.com/open-artifacts-ai/open-artifacts/issues/3046)) ([51c82a7](https://github.com/open-artifacts-ai/open-artifacts/commit/51c82a72b02368e74fd9f5e0b2b1cfba304764e8))


### Bug Fixes

* **viewer:** the events socket's hello refetches comments ([#3062](https://github.com/open-artifacts-ai/open-artifacts/issues/3062)) ([93234ce](https://github.com/open-artifacts-ai/open-artifacts/commit/93234ce4090cc1b9fc06fdf86c72c73dc2cb43f0))

## [0.242.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.242.1...v0.242.2) (2026-11-24)


### Bug Fixes

* **signin:** invited help line, try another account, keep the requested path ([#3029](https://github.com/open-artifacts-ai/open-artifacts/issues/3029)) ([#3058](https://github.com/open-artifacts-ai/open-artifacts/issues/3058)) ([e43067e](https://github.com/open-artifacts-ai/open-artifacts/commit/e43067e408a590f937abbf0fabc5efcc675bfbe8))

## [0.242.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.242.0...v0.242.1) (2026-11-24)


### Bug Fixes

* **comments:** a new whole-page note shows at the top, in view ([#3032](https://github.com/open-artifacts-ai/open-artifacts/issues/3032)) ([#3038](https://github.com/open-artifacts-ai/open-artifacts/issues/3038)) ([e19f636](https://github.com/open-artifacts-ai/open-artifacts/commit/e19f636c9e4f4caec2cd2f4281599fc18cc92de5))
* **onboarding:** connector path for Claude and ChatGPT members; clearer expired-invite and Google copy ([#3034](https://github.com/open-artifacts-ai/open-artifacts/issues/3034)) ([34fbf6d](https://github.com/open-artifacts-ai/open-artifacts/commit/34fbf6dd87137b48f749c727c8df19bf8231410d))

## [0.242.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.241.0...v0.242.0) (2026-11-24)


### Features

* **bus:** status and doctor show this project's habits ([#3008](https://github.com/open-artifacts-ai/open-artifacts/issues/3008)) ([#3022](https://github.com/open-artifacts-ai/open-artifacts/issues/3022)) ([3e71c5d](https://github.com/open-artifacts-ai/open-artifacts/commit/3e71c5defab29e7dd169a6ca322b2b700d967dd0))
* **copy:** who sees and changes live data; full-width html in the skill ([#3035](https://github.com/open-artifacts-ai/open-artifacts/issues/3035)) ([f4f108b](https://github.com/open-artifacts-ai/open-artifacts/commit/f4f108b1268de5482b67d5f098a76e317943f7f1))
* **mcp:** let agents view authorized comment pictures ([#3007](https://github.com/open-artifacts-ai/open-artifacts/issues/3007)) ([#3010](https://github.com/open-artifacts-ai/open-artifacts/issues/3010)) ([65e472c](https://github.com/open-artifacts-ai/open-artifacts/commit/65e472c08f1d05d1b9e0e323d27a7cf071218426))


### Bug Fixes

* **bus:** a plain `opencode` TUI attaches on macOS ([#3020](https://github.com/open-artifacts-ai/open-artifacts/issues/3020)) ([#3021](https://github.com/open-artifacts-ai/open-artifacts/issues/3021)) ([c902581](https://github.com/open-artifacts-ai/open-artifacts/commit/c902581988480d228aefbecc72bf9ceb2b8fa19a))
* **bus:** a session that ended while the daemon was down still leaves the hub ([#3028](https://github.com/open-artifacts-ai/open-artifacts/issues/3028)) ([#3036](https://github.com/open-artifacts-ai/open-artifacts/issues/3036)) ([f055b21](https://github.com/open-artifacts-ai/open-artifacts/commit/f055b21ec75db6d1cfb2c4264852b07d72ddad6b))
* **comments:** Reply puts the caret in the reply box ([#3042](https://github.com/open-artifacts-ai/open-artifacts/issues/3042)) ([#3047](https://github.com/open-artifacts-ai/open-artifacts/issues/3047)) ([10d1330](https://github.com/open-artifacts-ai/open-artifacts/commit/10d1330d1b1c010c1d52c26b609395ebed8066fd))
* **viewer:** a restored tab heals its expired frame on wake ([#2959](https://github.com/open-artifacts-ai/open-artifacts/issues/2959)) ([#3033](https://github.com/open-artifacts-ai/open-artifacts/issues/3033)) ([774ec29](https://github.com/open-artifacts-ai/open-artifacts/commit/774ec2989a415aa13408e1f7d5e184e9eae7b36b))

## [0.241.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.240.0...v0.241.0) (2026-11-22)


### Features

* **bus:** per-project habits by default ([#2966](https://github.com/open-artifacts-ai/open-artifacts/issues/2966)) ([#3003](https://github.com/open-artifacts-ai/open-artifacts/issues/3003)) ([5396944](https://github.com/open-artifacts-ai/open-artifacts/commit/5396944f604d2845e1622713ccb3e83888aedd78))

## [0.240.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.239.2...v0.240.0) (2026-11-21)


### Features

* **bus:** habits can live in the project, with the git guard ([#2966](https://github.com/open-artifacts-ai/open-artifacts/issues/2966)) ([#2998](https://github.com/open-artifacts-ai/open-artifacts/issues/2998)) ([5240eb2](https://github.com/open-artifacts-ai/open-artifacts/commit/5240eb2524c1cc8d01de334b5f9d6f02ecb64ca8))

## [0.239.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.239.1...v0.239.2) (2026-11-21)


### Bug Fixes

* **bus:** bundle @oa/shared/secrets from source, so the release can pack oa-bus ([#2993](https://github.com/open-artifacts-ai/open-artifacts/issues/2993)) ([a154673](https://github.com/open-artifacts-ai/open-artifacts/commit/a15467377593c189cb6ba02c0122688e1c65904c))

## [0.239.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.239.0...v0.239.1) (2026-11-21)


### Bug Fixes

* **bus:** a Codex entry that signs in another way still links ([#2954](https://github.com/open-artifacts-ai/open-artifacts/issues/2954)) ([#2983](https://github.com/open-artifacts-ai/open-artifacts/issues/2983)) ([a78c5ce](https://github.com/open-artifacts-ai/open-artifacts/commit/a78c5ce6986cab034a58fb572f87083a2195a989))

## [0.239.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.238.0...v0.239.0) (2026-11-21)


### Features

* **asks:** the read route for a page's ask slots ([#2426](https://github.com/open-artifacts-ai/open-artifacts/issues/2426) B, [#2536](https://github.com/open-artifacts-ai/open-artifacts/issues/2536)), slice (a) ([#2974](https://github.com/open-artifacts-ai/open-artifacts/issues/2974)) ([0ee23a2](https://github.com/open-artifacts-ai/open-artifacts/commit/0ee23a20c7ed7c00c5f9f4ffa5ceab4a124b9457))

## [0.238.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.237.0...v0.238.0) (2026-11-21)


### Features

* **share:** show the sharer's own pause in the share panel ([#2741](https://github.com/open-artifacts-ai/open-artifacts/issues/2741)) ([#2967](https://github.com/open-artifacts-ai/open-artifacts/issues/2967)) ([3d2cdd9](https://github.com/open-artifacts-ai/open-artifacts/commit/3d2cdd989b84bf0ab17b754c468d889f5d8599f1))

## [0.237.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.236.0...v0.237.0) (2026-11-21)


### Features

* **onboarding:** a "Comment on a page" step for every member ([#2953](https://github.com/open-artifacts-ai/open-artifacts/issues/2953)) ([#2964](https://github.com/open-artifacts-ai/open-artifacts/issues/2964)) ([6089dd9](https://github.com/open-artifacts-ai/open-artifacts/commit/6089dd9f82a5933b116bd5587ba907c86f869bdd))

## [0.236.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.235.2...v0.236.0) (2026-11-20)


### Features

* **viewer:** the page bar on a phone is two rows, with asks waiting on Comments ([#2622](https://github.com/open-artifacts-ai/open-artifacts/issues/2622)) ([#2951](https://github.com/open-artifacts-ai/open-artifacts/issues/2951)) ([67a0491](https://github.com/open-artifacts-ai/open-artifacts/commit/67a0491002c7a1fdfde763d81d4bdf158438e1a8))


### Bug Fixes

* **notifications:** settings work without browser push, and say who turns it on ([#2943](https://github.com/open-artifacts-ai/open-artifacts/issues/2943), [#2942](https://github.com/open-artifacts-ai/open-artifacts/issues/2942)) ([#2944](https://github.com/open-artifacts-ai/open-artifacts/issues/2944)) ([51627ae](https://github.com/open-artifacts-ai/open-artifacts/commit/51627ae8d06ac9bd281ea2327768c1c320328b01))

## [0.235.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.235.1...v0.235.2) (2026-11-20)


### Bug Fixes

* **viewer:** the expiry page announces itself, so a restored frame heals ([#2959](https://github.com/open-artifacts-ai/open-artifacts/issues/2959)) ([#2960](https://github.com/open-artifacts-ai/open-artifacts/issues/2960)) ([9424222](https://github.com/open-artifacts-ai/open-artifacts/commit/942422242e22651e1fad00b074db2c1a34e45b2a))

## [0.235.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.235.0...v0.235.1) (2026-11-19)


### Bug Fixes

* **bus:** revalidate Codex calls after a resumed thread rotates its transcript ([#2958](https://github.com/open-artifacts-ai/open-artifacts/issues/2958)) ([1a50a6b](https://github.com/open-artifacts-ai/open-artifacts/commit/1a50a6b460c5e6b5079c4905a6a1d2326ecaaaec))

## [0.235.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.234.0...v0.235.0) (2026-11-19)


### Features

* **dashboard:** the owner can pause bus updates ([#2552](https://github.com/open-artifacts-ai/open-artifacts/issues/2552)) ([#2819](https://github.com/open-artifacts-ai/open-artifacts/issues/2819)) ([3870f19](https://github.com/open-artifacts-ai/open-artifacts/commit/3870f19518730d3de144729885d9b1a6844f4728))

## [0.234.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.233.0...v0.234.0) (2026-11-19)


### Features

* **bus:** with no version named, machines follow the instance (pause, 24 h soak, forward only) ([#2552](https://github.com/open-artifacts-ai/open-artifacts/issues/2552)) ([#2814](https://github.com/open-artifacts-ai/open-artifacts/issues/2814)) ([ea1a317](https://github.com/open-artifacts-ai/open-artifacts/commit/ea1a31706aab29d89ea4f765af6dd541b16fa4f2))


### Bug Fixes

* **agents:** a held request whose record failed to write is repaired nightly ([#2851](https://github.com/open-artifacts-ai/open-artifacts/issues/2851)) ([#2934](https://github.com/open-artifacts-ai/open-artifacts/issues/2934)) ([8fdac99](https://github.com/open-artifacts-ai/open-artifacts/commit/8fdac99f7580b09cdaeb0a50b3bae091bec1e415))

## [0.233.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.232.1...v0.233.0) (2026-11-19)


### Features

* **asks:** every ask offers "Something else" with a typed answer ([#2895](https://github.com/open-artifacts-ai/open-artifacts/issues/2895)) ([#2901](https://github.com/open-artifacts-ai/open-artifacts/issues/2901)) ([72010c7](https://github.com/open-artifacts-ai/open-artifacts/commit/72010c70905057a8d98e2a840bfaf97ae00e2d57))


### Bug Fixes

* **viewer:** a guest commenter's title bar reads Can comment, not Viewer ([#2932](https://github.com/open-artifacts-ai/open-artifacts/issues/2932)) ([#2933](https://github.com/open-artifacts-ai/open-artifacts/issues/2933)) ([81f1703](https://github.com/open-artifacts-ai/open-artifacts/commit/81f1703f9d857905cf9ca19d6a77b39d708703b8))

## [0.232.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.232.0...v0.232.1) (2026-11-19)


### Bug Fixes

* **agents:** the held-request notice says when the words changed ([#2907](https://github.com/open-artifacts-ai/open-artifacts/issues/2907)) ([#2928](https://github.com/open-artifacts-ai/open-artifacts/issues/2928)) ([8eab682](https://github.com/open-artifacts-ai/open-artifacts/commit/8eab6820336b3b22b581eb61d360c504f37240ec))

## [0.232.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.231.1...v0.232.0) (2026-11-19)


### Features

* **agents:** "Send held requests to my phone" in Settings ([#2577](https://github.com/open-artifacts-ai/open-artifacts/issues/2577)) ([#2923](https://github.com/open-artifacts-ai/open-artifacts/issues/2923)) ([3668eba](https://github.com/open-artifacts-ai/open-artifacts/commit/3668ebae654163bcddb94c817cc0b64f29e1f869))
* **asks:** answer any ask in your own words, never a yes ([#2895](https://github.com/open-artifacts-ai/open-artifacts/issues/2895)) ([#2925](https://github.com/open-artifacts-ai/open-artifacts/issues/2925)) ([cb06d2a](https://github.com/open-artifacts-ai/open-artifacts/commit/cb06d2a5370e84dacbad2bd36ad4b6a09988aca2))

## [0.231.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.231.0...v0.231.1) (2026-11-19)


### Bug Fixes

* **wording:** people read "sharing by link" in spaces and settings, not "public" ([#2509](https://github.com/open-artifacts-ai/open-artifacts/issues/2509) slice 2) ([#2910](https://github.com/open-artifacts-ai/open-artifacts/issues/2910)) ([edff3d8](https://github.com/open-artifacts-ai/open-artifacts/commit/edff3d8166ec8f4c9aa0e5b6881f1ce45244b675))

## [0.231.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.230.0...v0.231.0) (2026-11-19)


### Features

* **notifications:** Mute in the page menu and on a For you ask, and the quiet-hours away line ([#2860](https://github.com/open-artifacts-ai/open-artifacts/issues/2860)) ([#2920](https://github.com/open-artifacts-ai/open-artifacts/issues/2920)) ([d374f86](https://github.com/open-artifacts-ai/open-artifacts/commit/d374f86bb0708b41ded92ce496c8b169d8192efe))
* **share:** a share that wasn't emailed for a private reason says so neutrally ([#2649](https://github.com/open-artifacts-ai/open-artifacts/issues/2649)) ([#2654](https://github.com/open-artifacts-ai/open-artifacts/issues/2654)) ([1e3b1f4](https://github.com/open-artifacts-ai/open-artifacts/commit/1e3b1f41f5675477c5935295f7a847f3b58dcd72))


### Bug Fixes

* **members:** an invite row on a codes-only instance says how they log in ([#2608](https://github.com/open-artifacts-ai/open-artifacts/issues/2608)) ([4e70e3d](https://github.com/open-artifacts-ai/open-artifacts/commit/4e70e3d97d87ab1fd6f3c50af03f278236c07efc))

## [0.230.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.229.0...v0.230.0) (2026-11-19)


### Features

* **agents:** Add a teammate, Who asked what and the share tick box ([#2577](https://github.com/open-artifacts-ai/open-artifacts/issues/2577) UI slice 2) ([#2912](https://github.com/open-artifacts-ai/open-artifacts/issues/2912)) ([abbf6d6](https://github.com/open-artifacts-ai/open-artifacts/commit/abbf6d6a4e4e54143c8d6b248c51b671e58bcdd5))

## [0.229.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.228.0...v0.229.0) (2026-11-19)


### Features

* **agents:** teammates list, memberId on shares, first-setup flag ([#2577](https://github.com/open-artifacts-ai/open-artifacts/issues/2577)) ([#2917](https://github.com/open-artifacts-ai/open-artifacts/issues/2917)) ([7f9bf99](https://github.com/open-artifacts-ai/open-artifacts/commit/7f9bf99b0913ad1bb1fbc5b7bb70f57ea6c99418))

## [0.228.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.227.0...v0.228.0) (2026-11-19)


### Features

* **agents:** risky steps described in general words ([#2893](https://github.com/open-artifacts-ai/open-artifacts/issues/2893)) ([#2916](https://github.com/open-artifacts-ai/open-artifacts/issues/2916)) ([ed8562a](https://github.com/open-artifacts-ai/open-artifacts/commit/ed8562a034d4ef551ab43286f6651cb915bc521c))

## [0.227.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.226.0...v0.227.0) (2026-11-19)


### Features

* **agents:** held requests to my phone, and on-your-list history ([#2577](https://github.com/open-artifacts-ai/open-artifacts/issues/2577), migration 0051) ([#2884](https://github.com/open-artifacts-ai/open-artifacts/issues/2884)) ([00ebcdf](https://github.com/open-artifacts-ai/open-artifacts/commit/00ebcdfc0015fd6aed433f6176447f53f012597a))

## [0.226.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.225.0...v0.226.0) (2026-11-19)


### Features

* **bus:** a Claude session joins another instance as a guest, only after using its tools ([#2793](https://github.com/open-artifacts-ai/open-artifacts/issues/2793) S3b) ([#2892](https://github.com/open-artifacts-ai/open-artifacts/issues/2892)) ([88dc188](https://github.com/open-artifacts-ai/open-artifacts/commit/88dc188a02805dd0b8e4d5eff40c2c0368ec5a6c))

## [0.225.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.224.0...v0.225.0) (2026-11-19)


### Features

* **agents:** add a teammate to the listens-to list, and who asked what ([#2577](https://github.com/open-artifacts-ai/open-artifacts/issues/2577)) ([#2878](https://github.com/open-artifacts-ai/open-artifacts/issues/2878)) ([8d19872](https://github.com/open-artifacts-ai/open-artifacts/commit/8d19872823a63c9181368f0dbd7ecad364d2ff57))
* **agents:** held requests, the listens-to list and the @ list states ([#2577](https://github.com/open-artifacts-ai/open-artifacts/issues/2577) UI slice 1) ([#2871](https://github.com/open-artifacts-ai/open-artifacts/issues/2871)) ([def1519](https://github.com/open-artifacts-ai/open-artifacts/commit/def15196e73db33458df2ca6ce2a89d62cf31895))


### Bug Fixes

* **agents:** held requests lapse: run lapseHeld in the daily cron ([#2577](https://github.com/open-artifacts-ai/open-artifacts/issues/2577)) ([#2898](https://github.com/open-artifacts-ai/open-artifacts/issues/2898)) ([fff58f3](https://github.com/open-artifacts-ai/open-artifacts/commit/fff58f3027c064a03773c0f985cf269c78167135))

## [0.224.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.223.0...v0.224.0) (2026-11-19)


### Features

* **asks:** no passkey on asks for now; no passkey UI in Settings ([#2864](https://github.com/open-artifacts-ai/open-artifacts/issues/2864)) ([#2881](https://github.com/open-artifacts-ai/open-artifacts/issues/2881)) ([c72a67a](https://github.com/open-artifacts-ai/open-artifacts/commit/c72a67a4053a730b73d5931415c442933b5ae054))


### Bug Fixes

* **asks:** an agent's pick never replaces a person's typed decision ([#2886](https://github.com/open-artifacts-ai/open-artifacts/issues/2886)) ([#2891](https://github.com/open-artifacts-ai/open-artifacts/issues/2891)) ([ed3aa7c](https://github.com/open-artifacts-ai/open-artifacts/commit/ed3aa7c00beb9deb9a94482969baabaf4b7e4cae))

## [0.223.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.222.0...v0.223.0) (2026-11-19)


### Features

* **asks:** no passkey on any ask for now ([#2864](https://github.com/open-artifacts-ai/open-artifacts/issues/2864)) ([#2885](https://github.com/open-artifacts-ai/open-artifacts/issues/2885)) ([bfe3be2](https://github.com/open-artifacts-ai/open-artifacts/commit/bfe3be2c74937a13aecb2caaf8c401c1d7cc9bca))
* **bus:** join the multi-instance slices, status and docs ([#2793](https://github.com/open-artifacts-ai/open-artifacts/issues/2793) S6) ([#2844](https://github.com/open-artifacts-ai/open-artifacts/issues/2844)) ([106fd2a](https://github.com/open-artifacts-ai/open-artifacts/commit/106fd2a8dab76c66586cc35ecc12f31474e86303))
* **bus:** upgrade by hand through the installed bus's proof check ([#2543](https://github.com/open-artifacts-ai/open-artifacts/issues/2543)) ([#2678](https://github.com/open-artifacts-ai/open-artifacts/issues/2678)) ([a006193](https://github.com/open-artifacts-ai/open-artifacts/commit/a00619329726ad941864507df79647c53b0817cb))

## [0.222.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.221.0...v0.222.0) (2026-11-19)


### Features

* **bus:** one sign-in proof per instance ([#2793](https://github.com/open-artifacts-ai/open-artifacts/issues/2793) S4) ([#2842](https://github.com/open-artifacts-ai/open-artifacts/issues/2842)) ([a639804](https://github.com/open-artifacts-ai/open-artifacts/commit/a6398046689d2c9f08f115463f80d92a5775ab5b))
* **comments:** catch up on answers and mentions since a time ([#2688](https://github.com/open-artifacts-ai/open-artifacts/issues/2688)) ([#2870](https://github.com/open-artifacts-ai/open-artifacts/issues/2870)) ([3323505](https://github.com/open-artifacts-ai/open-artifacts/commit/3323505bf754b750eedc5d954f50b08bedb1a756))


### Bug Fixes

* **bus:** habits ask before anything hard to undo or that reaches people; read own-words answers ([#2893](https://github.com/open-artifacts-ai/open-artifacts/issues/2893), [#2895](https://github.com/open-artifacts-ai/open-artifacts/issues/2895)) ([#2904](https://github.com/open-artifacts-ai/open-artifacts/issues/2904)) ([deec326](https://github.com/open-artifacts-ai/open-artifacts/commit/deec3262b71b2c6d2927bf296d3783b15755fa18))

## [0.221.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.220.0...v0.221.0) (2026-11-19)


### Features

* **bus:** one daemon talks to several hubs ([#2793](https://github.com/open-artifacts-ai/open-artifacts/issues/2793) S3) ([#2839](https://github.com/open-artifacts-ai/open-artifacts/issues/2839)) ([84c5398](https://github.com/open-artifacts-ai/open-artifacts/commit/84c5398b2b56638b61aba246f7b9d0280a24a495))
* **onboarding:** chat-only members see three setup steps, not five ([#2887](https://github.com/open-artifacts-ai/open-artifacts/issues/2887)) ([b1fb1fb](https://github.com/open-artifacts-ai/open-artifacts/commit/b1fb1fb68bd0f4c3728e1a7edcc806d84f091282))
* **setup:** self-host setup and upgrade generate the VAPID push keys ([#2775](https://github.com/open-artifacts-ai/open-artifacts/issues/2775)) ([#2863](https://github.com/open-artifacts-ai/open-artifacts/issues/2863)) ([74592d4](https://github.com/open-artifacts-ai/open-artifacts/commit/74592d437861045495ebd534ab41dc28eaee177a))


### Bug Fixes

* **bus:** habits no longer tell agents to wait for a passkey on asks ([#2864](https://github.com/open-artifacts-ai/open-artifacts/issues/2864)) ([#2866](https://github.com/open-artifacts-ai/open-artifacts/issues/2866)) ([8f357c2](https://github.com/open-artifacts-ai/open-artifacts/commit/8f357c2a36650897e25866a54b46d97a9dc0244d))
* **bus:** running sessions stay linked across a daemon restart, an upgrade and claude --resume ([#2861](https://github.com/open-artifacts-ai/open-artifacts/issues/2861)) ([#2869](https://github.com/open-artifacts-ai/open-artifacts/issues/2869)) ([e82975f](https://github.com/open-artifacts-ai/open-artifacts/commit/e82975f3aa59877a42307c0a0c4614bf9aa2b82a))
* **plans:** drop outside-sharing controls from the plan cards ([#2853](https://github.com/open-artifacts-ai/open-artifacts/issues/2853)) ([#2877](https://github.com/open-artifacts-ai/open-artifacts/issues/2877)) ([b582700](https://github.com/open-artifacts-ai/open-artifacts/commit/b582700cd4af36ce0f87f1215dcbe6322dc50e27))

## [0.220.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.219.1...v0.220.0) (2026-11-18)


### Features

* **comments:** mention people in a comment ([#2784](https://github.com/open-artifacts-ai/open-artifacts/issues/2784)) ([e1ba320](https://github.com/open-artifacts-ai/open-artifacts/commit/e1ba320e148053a038b25f94f0b7defab2887fa0))

## [0.219.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.219.0...v0.219.1) (2026-11-18)


### Bug Fixes

* **agents:** a held reply stays masked when the hold write fails ([#2733](https://github.com/open-artifacts-ai/open-artifacts/issues/2733)) ([#2850](https://github.com/open-artifacts-ai/open-artifacts/issues/2850)) ([bbd27ec](https://github.com/open-artifacts-ai/open-artifacts/commit/bbd27ecb0dd104998ca437edaece3e5bf8d0770a))

## [0.219.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.218.0...v0.219.0) (2026-11-18)


### Features

* **agents:** askState on the page's agent list ([#2577](https://github.com/open-artifacts-ai/open-artifacts/issues/2577) slice 2) ([#2845](https://github.com/open-artifacts-ai/open-artifacts/issues/2845)) ([95d0319](https://github.com/open-artifacts-ai/open-artifacts/commit/95d0319a7e9ba3b30afdca41cd12bc3b4cbf21c6))


### Bug Fixes

* **bus:** safer reads of instance key files ([#2793](https://github.com/open-artifacts-ai/open-artifacts/issues/2793) S1b) ([#2835](https://github.com/open-artifacts-ai/open-artifacts/issues/2835)) ([5e7b557](https://github.com/open-artifacts-ai/open-artifacts/commit/5e7b557d301ff0fa971ac8cb5a4689f24c55a60d))

## [0.218.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.217.0...v0.218.0) (2026-11-18)


### Features

* **bus:** folder map, oa-bus use, per-instance approvals ([#2793](https://github.com/open-artifacts-ai/open-artifacts/issues/2793) S2) ([#2834](https://github.com/open-artifacts-ai/open-artifacts/issues/2834)) ([1688b3e](https://github.com/open-artifacts-ai/open-artifacts/commit/1688b3e56e7f944149f7dca8650c8e9bbab1310c))

## [0.217.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.216.0...v0.217.0) (2026-11-18)


### Features

* **agents:** the held-requests switch and the listens-to list ([#2577](https://github.com/open-artifacts-ai/open-artifacts/issues/2577) slice 2) ([#2843](https://github.com/open-artifacts-ai/open-artifacts/issues/2843)) ([f9f12fb](https://github.com/open-artifacts-ai/open-artifacts/commit/f9f12fb8ebc163a6db5f9e1b75aef8fd5c1a3ad0))
* **mcp:** an unlinked agent is told so on every write ([#2688](https://github.com/open-artifacts-ai/open-artifacts/issues/2688)) ([#2841](https://github.com/open-artifacts-ai/open-artifacts/issues/2841)) ([c1f6103](https://github.com/open-artifacts-ai/open-artifacts/commit/c1f61034bcb9ae02880c795504974b1a4173e83b))

## [0.216.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.215.0...v0.216.0) (2026-11-18)


### Features

* **bus:** instance store and oa-bus add ([#2793](https://github.com/open-artifacts-ai/open-artifacts/issues/2793) S1) ([#2833](https://github.com/open-artifacts-ai/open-artifacts/issues/2833)) ([41b4290](https://github.com/open-artifacts-ai/open-artifacts/commit/41b4290fc182f94108e19ce776506fe3402e014b))
* **sharing:** key the opt-out hash with the install's own key ([#2820](https://github.com/open-artifacts-ai/open-artifacts/issues/2820)) ([#2829](https://github.com/open-artifacts-ai/open-artifacts/issues/2829)) ([d5e3bb6](https://github.com/open-artifacts-ai/open-artifacts/commit/d5e3bb6eb32e3e57834383b204c306acd31edb50))


### Bug Fixes

* **bus:** the proof a session is sending is never evicted; proofs wait for a late join ([#2811](https://github.com/open-artifacts-ai/open-artifacts/issues/2811)) ([cd1ac11](https://github.com/open-artifacts-ai/open-artifacts/commit/cd1ac1135e070277e00d0b8753f65922fc1f9159))
* **sharing:** an opt-out can't be told apart from a failed send ([#2716](https://github.com/open-artifacts-ai/open-artifacts/issues/2716)) ([#2821](https://github.com/open-artifacts-ai/open-artifacts/issues/2821)) ([b6fae13](https://github.com/open-artifacts-ai/open-artifacts/commit/b6fae13d0c37cd2fbeca22072505fb51c3978256))

## [0.215.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.214.1...v0.215.0) (2026-11-18)


### Features

* **bus:** a proof header that is not a proof logs reason=malformed (length only) ([#2826](https://github.com/open-artifacts-ai/open-artifacts/issues/2826)) ([f4a0c5f](https://github.com/open-artifacts-ai/open-artifacts/commit/f4a0c5fcc74276c92f9989cb28ce583407de3c19))

## [0.214.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.214.0...v0.214.1) (2026-11-18)


### Bug Fixes

* **auth:** login domains are editable only when the platform says so ([#2520](https://github.com/open-artifacts-ai/open-artifacts/issues/2520)) ([#2822](https://github.com/open-artifacts-ai/open-artifacts/issues/2822)) ([581ca99](https://github.com/open-artifacts-ai/open-artifacts/commit/581ca99bdfcdbce317b7533ffe203fc4a46458d6))

## [0.214.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.213.0...v0.214.0) (2026-11-18)


### Features

* **auth:** an owner's proven login domain is applied through the platform ([#2520](https://github.com/open-artifacts-ai/open-artifacts/issues/2520)) ([#2802](https://github.com/open-artifacts-ai/open-artifacts/issues/2802)) ([bff38cc](https://github.com/open-artifacts-ai/open-artifacts/commit/bff38cc08761ddcaea320f0491e4aaa6c6870931))
* **bus:** a proof miss logs why (unbound, closed, unlinked, revoked) ([#2810](https://github.com/open-artifacts-ai/open-artifacts/issues/2810)) ([316ca2d](https://github.com/open-artifacts-ai/open-artifacts/commit/316ca2deb4c4ee219518fc27a02108e94ce5fc3c))
* **bus:** the updater loop is on; machines move only to a version the instance names ([#2552](https://github.com/open-artifacts-ai/open-artifacts/issues/2552)) ([#2812](https://github.com/open-artifacts-ai/open-artifacts/issues/2812)) ([af2fdd3](https://github.com/open-artifacts-ai/open-artifacts/commit/af2fdd3893b032034ec750f5b75dc4046e815798))
* **sharing:** a recipient can undo their own opt-out from the signed link ([#2653](https://github.com/open-artifacts-ai/open-artifacts/issues/2653)) ([#2815](https://github.com/open-artifacts-ai/open-artifacts/issues/2815)) ([40de200](https://github.com/open-artifacts-ai/open-artifacts/commit/40de20064147935a51e2f086bc26cf960eefac5c))


### Bug Fixes

* **auth:** log why a login code wasn't sent ([#2656](https://github.com/open-artifacts-ai/open-artifacts/issues/2656)) ([#2813](https://github.com/open-artifacts-ai/open-artifacts/issues/2813)) ([2b4af1c](https://github.com/open-artifacts-ai/open-artifacts/commit/2b4af1cd6612d809c55ce23dbe7c1d89c763cee5))
* **bus-cli:** status and doctor point an update at the checked install, never npx ([#2803](https://github.com/open-artifacts-ai/open-artifacts/issues/2803)) ([e764428](https://github.com/open-artifacts-ai/open-artifacts/commit/e764428075aaf0a9091ce3aacb8e4f63d5831850))
* **bus:** a second bus home never claims Claude sessions it only scanned ([#2806](https://github.com/open-artifacts-ai/open-artifacts/issues/2806)) ([#2807](https://github.com/open-artifacts-ai/open-artifacts/issues/2807)) ([31aa44e](https://github.com/open-artifacts-ai/open-artifacts/commit/31aa44ee6190fbaf970634ff095a193e46d145db))
* **bus:** page the run-version fan-out; the cron drains the rest ([#2719](https://github.com/open-artifacts-ai/open-artifacts/issues/2719)) ([#2800](https://github.com/open-artifacts-ai/open-artifacts/issues/2800)) ([2425970](https://github.com/open-artifacts-ai/open-artifacts/commit/24259703c463a25f1de82ce31f7bf47e16a7d0a4))

## [0.213.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.212.0...v0.213.0) (2026-11-18)


### Features

* **bus:** during quiet hours my own agents see "away until" (hub side, [#2759](https://github.com/open-artifacts-ai/open-artifacts/issues/2759)) ([#2790](https://github.com/open-artifacts-ai/open-artifacts/issues/2790)) ([76eafcf](https://github.com/open-artifacts-ai/open-artifacts/commit/76eafcfd4dc5c4bc76dc7b86f20e654cbe8ab83d))
* **notifications:** browser notifications for what needs you ([#2512](https://github.com/open-artifacts-ai/open-artifacts/issues/2512) slice 3) ([#2677](https://github.com/open-artifacts-ai/open-artifacts/issues/2677)) ([a80bbbe](https://github.com/open-artifacts-ai/open-artifacts/commit/a80bbbe5947ee4ed24ceaf96ae9b88f4d57e491f))
* **push:** a mention of me sends a browser notification ([#2781](https://github.com/open-artifacts-ai/open-artifacts/issues/2781)) ([#2798](https://github.com/open-artifacts-ai/open-artifacts/issues/2798)) ([75a4138](https://github.com/open-artifacts-ai/open-artifacts/commit/75a413899af5a694ab429d757c0fd80d74bf1586))
* **settings:** notification settings, and the comment quote on mention rows ([#2512](https://github.com/open-artifacts-ai/open-artifacts/issues/2512) slice 2) ([#2674](https://github.com/open-artifacts-ai/open-artifacts/issues/2674)) ([5cd2276](https://github.com/open-artifacts-ai/open-artifacts/commit/5cd22760bce234c5dca3e28a5b18cefeb908368b))


### Bug Fixes

* **bus:** back-outs after the ack report held; held step backs; no stale run_version push ([#2719](https://github.com/open-artifacts-ai/open-artifacts/issues/2719)) ([#2797](https://github.com/open-artifacts-ai/open-artifacts/issues/2797)) ([8c7d062](https://github.com/open-artifacts-ai/open-artifacts/commit/8c7d0627a0882cccc8c2c0aad99220e661bd27b0))

## [0.212.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.211.0...v0.212.0) (2026-11-18)


### Features

* **bus:** owner_away cap, hello_ok field and frame; self shows away-until ([#2759](https://github.com/open-artifacts-ai/open-artifacts/issues/2759)) ([#2788](https://github.com/open-artifacts-ai/open-artifacts/issues/2788)) ([a6d5fa0](https://github.com/open-artifacts-ai/open-artifacts/commit/a6d5fa02408cbf93bce307d4ba97b6168069d431))
* **comments:** [@mention](https://github.com/mention) a person; a mention of me is Needs you ([#2770](https://github.com/open-artifacts-ai/open-artifacts/issues/2770)) ([#2780](https://github.com/open-artifacts-ai/open-artifacts/issues/2780)) ([33b22fb](https://github.com/open-artifacts-ai/open-artifacts/commit/33b22fb6af4b7fb030f2ac345614a07663090f00))

## [0.211.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.210.0...v0.211.0) (2026-11-18)


### Features

* **foryou:** waiting mark on the page's ask and the Library card ([#1910](https://github.com/open-artifacts-ai/open-artifacts/issues/1910)) ([#2779](https://github.com/open-artifacts-ai/open-artifacts/issues/2779)) ([173e13f](https://github.com/open-artifacts-ai/open-artifacts/commit/173e13f77fe79804ff6c8c6c268f502b78242652))

## [0.210.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.209.0...v0.210.0) (2026-11-18)


### Features

* **inbox:** "While you were away" after quiet hours ([#2512](https://github.com/open-artifacts-ai/open-artifacts/issues/2512)) ([#2772](https://github.com/open-artifacts-ai/open-artifacts/issues/2772)) ([8d3ba33](https://github.com/open-artifacts-ai/open-artifacts/commit/8d3ba3368d14bb490498e0dcd82a9df8e44fbf54))
* **notifications:** browser push sender ([#2512](https://github.com/open-artifacts-ai/open-artifacts/issues/2512) S5) ([#2774](https://github.com/open-artifacts-ai/open-artifacts/issues/2774)) ([eb73217](https://github.com/open-artifacts-ai/open-artifacts/commit/eb732179feb9387a1c4766ca5f992ac6dc8a6c3e))

## [0.209.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.208.0...v0.209.0) (2026-11-18)


### Features

* **asks:** the waiting mark on the page's ask card and the Library card ([#2512](https://github.com/open-artifacts-ai/open-artifacts/issues/2512)) ([#2778](https://github.com/open-artifacts-ai/open-artifacts/issues/2778)) ([c5e4db1](https://github.com/open-artifacts-ai/open-artifacts/commit/c5e4db1e13c0d0cb1077c6ad3990140a46270dcb))
* **bus:** notices carry structured fields to the agent as data ([#2768](https://github.com/open-artifacts-ai/open-artifacts/issues/2768)) ([#2771](https://github.com/open-artifacts-ai/open-artifacts/issues/2771)) ([e8d8ca9](https://github.com/open-artifacts-ai/open-artifacts/commit/e8d8ca9efc3169e9d10f78d9ad10214bbbd25ac2))
* **notifications:** settings, quiet hours and mutes server ([#2512](https://github.com/open-artifacts-ai/open-artifacts/issues/2512) S4) ([#2769](https://github.com/open-artifacts-ai/open-artifacts/issues/2769)) ([ffb6d1b](https://github.com/open-artifacts-ai/open-artifacts/commit/ffb6d1b8bf9af91b430f2be728861def649169cd))

## [0.208.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.207.0...v0.208.0) (2026-11-18)


### Features

* **comments:** attach pictures to a comment ([#2508](https://github.com/open-artifacts-ai/open-artifacts/issues/2508) A2) ([#2655](https://github.com/open-artifacts-ai/open-artifacts/issues/2655)) ([ec44898](https://github.com/open-artifacts-ai/open-artifacts/commit/ec448983f7fc16686fdd01347f73717570ba6171))
* **inbox:** Later on a Needs-you item, once, and the agent is told ([#2762](https://github.com/open-artifacts-ai/open-artifacts/issues/2762)) ([#2766](https://github.com/open-artifacts-ai/open-artifacts/issues/2766)) ([f1f1c60](https://github.com/open-artifacts-ai/open-artifacts/commit/f1f1c60a7de36c6911391ec243e9d32cd1470b04))


### Bug Fixes

* **docs:** no new-version prompt for your own doc edits; chip never greys the screen ([#2750](https://github.com/open-artifacts-ai/open-artifacts/issues/2750), [#2751](https://github.com/open-artifacts-ai/open-artifacts/issues/2751)) ([#2754](https://github.com/open-artifacts-ai/open-artifacts/issues/2754)) ([f8c749e](https://github.com/open-artifacts-ai/open-artifacts/commit/f8c749e1670692fad0c11414159028e535ee0c92))
* **docs:** phone toolbar stays in view and solid; content clears the status bar ([#2753](https://github.com/open-artifacts-ai/open-artifacts/issues/2753)) ([#2760](https://github.com/open-artifacts-ai/open-artifacts/issues/2760)) ([5a8ffa1](https://github.com/open-artifacts-ai/open-artifacts/commit/5a8ffa109f6ca61efacc3149d3102f27833ba5a7))
* **docs:** show a doc's title once ([#2756](https://github.com/open-artifacts-ai/open-artifacts/issues/2756)) ([#2758](https://github.com/open-artifacts-ai/open-artifacts/issues/2758)) ([15a5e42](https://github.com/open-artifacts-ai/open-artifacts/commit/15a5e42d884213f6d5b2d97ed899ea6f9d13c0b3))
* **docs:** the save state settles instead of flickering while typing ([#2752](https://github.com/open-artifacts-ai/open-artifacts/issues/2752)) ([#2755](https://github.com/open-artifacts-ai/open-artifacts/issues/2755)) ([810e391](https://github.com/open-artifacts-ai/open-artifacts/commit/810e3915294f2c5e6786bf3c5daf1a3c42605eab))
* **foryou:** Later sends the browser's time zone ([#2762](https://github.com/open-artifacts-ai/open-artifacts/issues/2762)) ([#2767](https://github.com/open-artifacts-ai/open-artifacts/issues/2767)) ([327c3ea](https://github.com/open-artifacts-ai/open-artifacts/commit/327c3ea59eaa849c4405f52b88446460ddb4b401))
* **inbox:** a waiting mark never counts from before the ask ([#2761](https://github.com/open-artifacts-ai/open-artifacts/issues/2761)) ([#2763](https://github.com/open-artifacts-ai/open-artifacts/issues/2763)) ([f9b2f11](https://github.com/open-artifacts-ai/open-artifacts/commit/f9b2f116a13ceab88131b267edf41a7143f8eb4a))

## [0.207.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.206.0...v0.207.0) (2026-11-18)


### Features

* **comments:** pictures in comments, server side ([#2508](https://github.com/open-artifacts-ai/open-artifacts/issues/2508) A1) ([#2660](https://github.com/open-artifacts-ai/open-artifacts/issues/2660)) ([ab67e48](https://github.com/open-artifacts-ai/open-artifacts/commit/ab67e4854483599e4eba575bcefa0e214f3cc814))

## [0.206.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.205.1...v0.206.0) (2026-11-18)


### Features

* **sharing:** pause a member's outside share emails on bounce or complaint ([#2650](https://github.com/open-artifacts-ai/open-artifacts/issues/2650)) ([#2662](https://github.com/open-artifacts-ai/open-artifacts/issues/2662)) ([e47bedd](https://github.com/open-artifacts-ai/open-artifacts/commit/e47bedd1af2cbc5936ba000f5113aa73b9188c24))

## [0.205.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.205.0...v0.205.1) (2026-11-18)


### Bug Fixes

* **comments:** the ask card beside a mark holds every one-click change, not only picks ([#2736](https://github.com/open-artifacts-ai/open-artifacts/issues/2736)) ([#2737](https://github.com/open-artifacts-ai/open-artifacts/issues/2737)) ([36fb87f](https://github.com/open-artifacts-ai/open-artifacts/commit/36fb87fe2ee6b0ab3c28efc60471c564efb06f6c))

## [0.205.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.204.0...v0.205.0) (2026-11-18)


### Features

* **comments:** an unanswered ask shows where it is anchored and opens beside it ([#2426](https://github.com/open-artifacts-ai/open-artifacts/issues/2426) A) ([#2729](https://github.com/open-artifacts-ai/open-artifacts/issues/2729)) ([d052e53](https://github.com/open-artifacts-ai/open-artifacts/commit/d052e5338fad96f5996750bc4e3a2df55caae463))
* **comments:** hold another person's agent's requests until they allow them ([#2577](https://github.com/open-artifacts-ai/open-artifacts/issues/2577) S1) ([#2726](https://github.com/open-artifacts-ai/open-artifacts/issues/2726)) ([3fa3d28](https://github.com/open-artifacts-ai/open-artifacts/commit/3fa3d288d1814c1adbc235f06289e28c7597b319))
* **sharing:** hosted opt-out checks the platform's list ([#2652](https://github.com/open-artifacts-ai/open-artifacts/issues/2652), install side) ([#2665](https://github.com/open-artifacts-ai/open-artifacts/issues/2665)) ([4de5297](https://github.com/open-artifacts-ai/open-artifacts/commit/4de52979fbb2b916e31b9ff2c2aecdb3c1a9097a))

## [0.204.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.203.0...v0.204.0) (2026-11-18)


### Features

* **inbox:** mentions and updates in For you ([#2512](https://github.com/open-artifacts-ai/open-artifacts/issues/2512) S2) ([#2575](https://github.com/open-artifacts-ai/open-artifacts/issues/2575)) ([17332ef](https://github.com/open-artifacts-ai/open-artifacts/commit/17332ef2c63510758d95f97bf3191ca3aa03af7b))
* **onboarding:** one setup reminder email, three days after a first login ([#2632](https://github.com/open-artifacts-ai/open-artifacts/issues/2632)) ([#2721](https://github.com/open-artifacts-ai/open-artifacts/issues/2721)) ([e864926](https://github.com/open-artifacts-ai/open-artifacts/commit/e8649269ec12b648429f564b4e3a670af73b0135))
* **setup:** installing the skill is its own step with a check ([#2624](https://github.com/open-artifacts-ai/open-artifacts/issues/2624)) ([#2720](https://github.com/open-artifacts-ai/open-artifacts/issues/2720)) ([3499cac](https://github.com/open-artifacts-ai/open-artifacts/commit/3499cac930275356f8be56638b3b25f7d3896bcf))

## [0.203.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.202.0...v0.203.0) (2026-11-18)


### Features

* **bus:** the instance names the version; machines report back ([#2552](https://github.com/open-artifacts-ai/open-artifacts/issues/2552)) ([#2579](https://github.com/open-artifacts-ai/open-artifacts/issues/2579)) ([28a93da](https://github.com/open-artifacts-ai/open-artifacts/commit/28a93da5a928cd3133c0b543b7d01a8ae708e975))

## [0.202.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.201.0...v0.202.0) (2026-11-18)


### Features

* **onboarding:** the invite email carries the agent setup line ([#2632](https://github.com/open-artifacts-ai/open-artifacts/issues/2632)) ([#2718](https://github.com/open-artifacts-ai/open-artifacts/issues/2718)) ([58d6f9b](https://github.com/open-artifacts-ai/open-artifacts/commit/58d6f9b6d04cccb56ff0b19bdc1bfd90e7ab454d))

## [0.201.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.200.0...v0.201.0) (2026-11-18)


### Features

* **provisioning-contract:** R29 also takes DOCS_PREVIEW ([#2715](https://github.com/open-artifacts-ai/open-artifacts/issues/2715)) ([33827c6](https://github.com/open-artifacts-ai/open-artifacts/commit/33827c669b3ef578c679886dd0466895ff637611))

## [0.200.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.199.7...v0.200.0) (2026-11-18)


### Features

* **docs:** DOCS_PREVIEW opens doc creation on staging only ([#2641](https://github.com/open-artifacts-ai/open-artifacts/issues/2641)) ([9f60435](https://github.com/open-artifacts-ai/open-artifacts/commit/9f60435b4b92315915e238102694be460e809bf1))

## [0.199.7](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.199.6...v0.199.7) (2026-11-17)


### Bug Fixes

* **viewer:** a guest with a Can comment share can comment ([#2702](https://github.com/open-artifacts-ai/open-artifacts/issues/2702)) ([#2703](https://github.com/open-artifacts-ai/open-artifacts/issues/2703)) ([8555a53](https://github.com/open-artifacts-ai/open-artifacts/commit/8555a532796d784f89f65934b6b14bebb975a066))

## [0.199.6](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.199.5...v0.199.6) (2026-11-17)


### Bug Fixes

* **bus:** say which Claude sessions are not linked, and why ([#2688](https://github.com/open-artifacts-ai/open-artifacts/issues/2688)) ([#2698](https://github.com/open-artifacts-ai/open-artifacts/issues/2698)) ([3d26c48](https://github.com/open-artifacts-ai/open-artifacts/commit/3d26c48beaa0e1e941059d16e3a25041e65b862c))

## [0.199.5](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.199.4...v0.199.5) (2026-11-17)


### Bug Fixes

* **bus:** link the instance's Claude entry at every scope, and say when it can't ([#2688](https://github.com/open-artifacts-ai/open-artifacts/issues/2688)) ([#2694](https://github.com/open-artifacts-ai/open-artifacts/issues/2694)) ([2c6f7f5](https://github.com/open-artifacts-ai/open-artifacts/commit/2c6f7f54aff613a0be079c6c775dd0d3dc708776))

## [0.199.4](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.199.3...v0.199.4) (2026-11-17)


### Bug Fixes

* **viewer:** recover a frame whose signed URL expired ([#2686](https://github.com/open-artifacts-ai/open-artifacts/issues/2686)) ([#2690](https://github.com/open-artifacts-ai/open-artifacts/issues/2690)) ([de02318](https://github.com/open-artifacts-ai/open-artifacts/commit/de02318bb878ba9a6c3d99ec6a8dc4d99017cd1e))

## [0.199.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.199.2...v0.199.3) (2026-11-16)


### Bug Fixes

* **t19:** erase each run's people on rl-a, and old runs' leftovers ([#2680](https://github.com/open-artifacts-ai/open-artifacts/issues/2680)) ([#2683](https://github.com/open-artifacts-ai/open-artifacts/issues/2683)) ([8f9d84c](https://github.com/open-artifacts-ai/open-artifacts/commit/8f9d84ce8a4d4c95a573bf441a97f600b94c0337))

## [0.199.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.199.1...v0.199.2) (2026-11-16)


### Bug Fixes

* **onboarding:** seed the Welcome after sign-in, not during it ([#2632](https://github.com/open-artifacts-ai/open-artifacts/issues/2632)) ([#2667](https://github.com/open-artifacts-ai/open-artifacts/issues/2667)) ([adf3628](https://github.com/open-artifacts-ai/open-artifacts/commit/adf362852cb03079a68661849f3487ce705912d4))

## [0.199.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.199.0...v0.199.1) (2026-11-16)


### Bug Fixes

* **bus:** Hermes shows as live from session start and wakes for mail ([#2647](https://github.com/open-artifacts-ai/open-artifacts/issues/2647)) ([#2648](https://github.com/open-artifacts-ai/open-artifacts/issues/2648)) ([d434a84](https://github.com/open-artifacts-ai/open-artifacts/commit/d434a840675c134a5415361f9436b673beb43246))

## [0.199.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.198.0...v0.199.0) (2026-11-16)


### Features

* **members:** a Setup column and Copy the setup line ([#2632](https://github.com/open-artifacts-ai/open-artifacts/issues/2632) slice 2) ([#2638](https://github.com/open-artifacts-ai/open-artifacts/issues/2638)) ([d60657e](https://github.com/open-artifacts-ai/open-artifacts/commit/d60657eae3af618fb06f9b246329764eb171861b))

## [0.198.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.197.0...v0.198.0) (2026-11-16)


### Features

* **onboarding:** every member gets their own Welcome and Library card ([#2632](https://github.com/open-artifacts-ai/open-artifacts/issues/2632) slice 1) ([#2634](https://github.com/open-artifacts-ai/open-artifacts/issues/2634)) ([d0340d0](https://github.com/open-artifacts-ai/open-artifacts/commit/d0340d087cd9fad762414274e5cf7f8d83b6bbf7))

## [0.197.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.196.0...v0.197.0) (2026-11-16)


### Features

* **onboarding:** per-person setup state, Welcome and Members setup on the server ([#2632](https://github.com/open-artifacts-ai/open-artifacts/issues/2632) server) ([#2639](https://github.com/open-artifacts-ai/open-artifacts/issues/2639)) ([8605ba7](https://github.com/open-artifacts-ai/open-artifacts/commit/8605ba75628c3b3f5bb53089cdae24c7bdc606b0))

## [0.196.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.195.0...v0.196.0) (2026-11-16)


### Features

* **share:** the Google-account note and why a share wasn't emailed ([#2590](https://github.com/open-artifacts-ai/open-artifacts/issues/2590)) ([#2626](https://github.com/open-artifacts-ai/open-artifacts/issues/2626)) ([2bf3a84](https://github.com/open-artifacts-ai/open-artifacts/commit/2bf3a84108f2d3ffbe586108bd8e7989e1d1092e))

## [0.195.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.194.0...v0.195.0) (2026-11-16)


### Features

* **sharing:** owner switch for outside sharing, share email limits and content ([#2590](https://github.com/open-artifacts-ai/open-artifacts/issues/2590)) ([#2620](https://github.com/open-artifacts-ai/open-artifacts/issues/2620)) ([6eea414](https://github.com/open-artifacts-ai/open-artifacts/commit/6eea414716d21cc7cdd4680626c376d60192fbbe))

## [0.194.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.193.1...v0.194.0) (2026-11-15)


### Features

* **comments:** withdraw, replace and edit ask cards ([#2511](https://github.com/open-artifacts-ai/open-artifacts/issues/2511)) ([#2623](https://github.com/open-artifacts-ai/open-artifacts/issues/2623)) ([0e72325](https://github.com/open-artifacts-ai/open-artifacts/commit/0e72325c9e67a7057be4bdf09b02c0929aa09abb))

## [0.193.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.193.0...v0.193.1) (2026-11-15)


### Bug Fixes

* **docs:** old docs give their existing clientIDs to the server ([#2615](https://github.com/open-artifacts-ai/open-artifacts/issues/2615) L2) ([#2617](https://github.com/open-artifacts-ai/open-artifacts/issues/2617)) ([c615f8c](https://github.com/open-artifacts-ai/open-artifacts/commit/c615f8c39baaa75066f03ae9d1dc96c82064f9af))

## [0.193.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.192.0...v0.193.0) (2026-11-15)


### Features

* **docs:** Save version, restore, doc version labels, comments on a selection ([#1100](https://github.com/open-artifacts-ai/open-artifacts/issues/1100)) ([#2551](https://github.com/open-artifacts-ai/open-artifacts/issues/2551)) ([a4bf39c](https://github.com/open-artifacts-ai/open-artifacts/commit/a4bf39c2304f529d46e797678ddd6bbdb650d674))

## [0.192.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.191.0...v0.192.0) (2026-11-15)


### Features

* **share:** someone outside gets Can view or Can comment ([#2590](https://github.com/open-artifacts-ai/open-artifacts/issues/2590)) ([#2597](https://github.com/open-artifacts-ai/open-artifacts/issues/2597)) ([5df2ee3](https://github.com/open-artifacts-ai/open-artifacts/commit/5df2ee324356a66f6e700c3c27f2ab1fc38395a6))


### Bug Fixes

* **docs:** a room refuses updates for another socket's clientID ([#2177](https://github.com/open-artifacts-ai/open-artifacts/issues/2177)) ([#2572](https://github.com/open-artifacts-ai/open-artifacts/issues/2572)) ([b7563d7](https://github.com/open-artifacts-ai/open-artifacts/commit/b7563d79c90071913d580570ac4d14cdb2c05dc5))
* **docs:** rate-limit save and restore; restores don't fill the size cap ([#2591](https://github.com/open-artifacts-ai/open-artifacts/issues/2591)) ([#2616](https://github.com/open-artifacts-ai/open-artifacts/issues/2616)) ([d5b29e5](https://github.com/open-artifacts-ai/open-artifacts/commit/d5b29e550a3ea360f619d8a05e733b868e07f866))
* **docs:** the skill lists edit_doc per install, at serve time ([#2578](https://github.com/open-artifacts-ai/open-artifacts/issues/2578)) ([#2614](https://github.com/open-artifacts-ai/open-artifacts/issues/2614)) ([9ae7051](https://github.com/open-artifacts-ai/open-artifacts/commit/9ae705104222d4e44fa3d0f3e85faf6e9f3a4ebe))

## [0.191.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.190.1...v0.191.0) (2026-11-15)


### Features

* **auth:** a weak Google login proves the address with an emailed code ([#2590](https://github.com/open-artifacts-ai/open-artifacts/issues/2590)) ([#2604](https://github.com/open-artifacts-ai/open-artifacts/issues/2604)) ([56084e5](https://github.com/open-artifacts-ai/open-artifacts/commit/56084e58014fc997cdccc0ea1f146915e87954e3))
* **docs:** save a named version and restore through the room ([#2496](https://github.com/open-artifacts-ai/open-artifacts/issues/2496), [#2140](https://github.com/open-artifacts-ai/open-artifacts/issues/2140)) ([#2555](https://github.com/open-artifacts-ai/open-artifacts/issues/2555)) ([a1baf32](https://github.com/open-artifacts-ai/open-artifacts/commit/a1baf32346f583684bc0c6908aeaee948bbb75ad))
* **sharing:** a commenter role for shares ([#2590](https://github.com/open-artifacts-ai/open-artifacts/issues/2590)) ([#2600](https://github.com/open-artifacts-ai/open-artifacts/issues/2600)) ([417e1dd](https://github.com/open-artifacts-ai/open-artifacts/commit/417e1ddbcc26b07e41926015c38f7e6857aa2b2b))
* **sign-in:** a guest Google turned away gets an emailed code ([#2590](https://github.com/open-artifacts-ai/open-artifacts/issues/2590)) ([#2607](https://github.com/open-artifacts-ai/open-artifacts/issues/2607)) ([3d90cb1](https://github.com/open-artifacts-ai/open-artifacts/commit/3d90cb13cbc634aab3f6d943f910df01aeb256f0))

## [0.190.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.190.0...v0.190.1) (2026-11-15)


### Bug Fixes

* **members:** the invite button waits for login settings; T19 waits for the dialog ([#2605](https://github.com/open-artifacts-ai/open-artifacts/issues/2605)) ([039f9a6](https://github.com/open-artifacts-ai/open-artifacts/commit/039f9a6895e6f860ee4f701ff608d1c1cd75ee3b))

## [0.190.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.189.0...v0.190.0) (2026-11-15)


### Features

* **auth:** a person a page is shared with logs in with Google as a guest ([#2590](https://github.com/open-artifacts-ai/open-artifacts/issues/2590)) ([#2595](https://github.com/open-artifacts-ai/open-artifacts/issues/2595)) ([d0d0642](https://github.com/open-artifacts-ai/open-artifacts/commit/d0d0642a8976e24d1f14eee159e669fe1556a2f6))
* **bus:** the updater: switch, self-check and step back ([#2552](https://github.com/open-artifacts-ai/open-artifacts/issues/2552)) ([#2573](https://github.com/open-artifacts-ai/open-artifacts/issues/2573)) ([158e11a](https://github.com/open-artifacts-ai/open-artifacts/commit/158e11a206b850ead9b0a62bb218b2763619e5e5))
* **docs:** edit_doc lets agents edit a doc through the room ([#1100](https://github.com/open-artifacts-ai/open-artifacts/issues/1100)) ([#2542](https://github.com/open-artifacts-ai/open-artifacts/issues/2542)) ([529d681](https://github.com/open-artifacts-ai/open-artifacts/commit/529d681262efe5a5d1865497595bf9e33094d95b))
* **viewer:** the guest bar, Shared with you, and Get your own ([#2590](https://github.com/open-artifacts-ai/open-artifacts/issues/2590)) ([#2599](https://github.com/open-artifacts-ai/open-artifacts/issues/2599)) ([838c2cc](https://github.com/open-artifacts-ai/open-artifacts/commit/838c2cc41e60b8c4434fa61f4227555923fbaacb))

## [0.189.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.188.0...v0.189.0) (2026-11-15)


### Features

* **auth:** login settings and per-address reach routes ([#2520](https://github.com/open-artifacts-ai/open-artifacts/issues/2520)) ([#2545](https://github.com/open-artifacts-ai/open-artifacts/issues/2545)) ([e1d0366](https://github.com/open-artifacts-ai/open-artifacts/commit/e1d036624d30445669c68837e8238dc59bc0f974))
* **billing:** count members for per-member billing ([#2580](https://github.com/open-artifacts-ai/open-artifacts/issues/2580)) ([#2587](https://github.com/open-artifacts-ai/open-artifacts/issues/2587)) ([4a1744b](https://github.com/open-artifacts-ai/open-artifacts/commit/4a1744ba99cc40f6db9fe074c54d93d20c307263))
* **setup:** the first install runs only the bytes it checked ([#2543](https://github.com/open-artifacts-ai/open-artifacts/issues/2543)) ([#2586](https://github.com/open-artifacts-ai/open-artifacts/issues/2586)) ([d122e37](https://github.com/open-artifacts-ai/open-artifacts/commit/d122e378901cffa0e67074ea8f47b9784131b5a0))


### Bug Fixes

* **comments:** guests count as outside for agent wake-ups ([#2592](https://github.com/open-artifacts-ai/open-artifacts/issues/2592)) ([60fb0fa](https://github.com/open-artifacts-ai/open-artifacts/commit/60fb0fa1585999e35b4d486e8a06fd82d608851e))
* **dashboard:** no transfer request per departed member on every load ([#2593](https://github.com/open-artifacts-ai/open-artifacts/issues/2593)) ([cc6bd40](https://github.com/open-artifacts-ai/open-artifacts/commit/cc6bd40f4ddc53c8b0f5b23688551d9ae64524d8))
* **settings:** the turn-off dialog counts members at the domain ([#2520](https://github.com/open-artifacts-ai/open-artifacts/issues/2520)) ([#2589](https://github.com/open-artifacts-ai/open-artifacts/issues/2589)) ([3b70b5d](https://github.com/open-artifacts-ai/open-artifacts/commit/3b70b5d52b237c08807477eb41eb7fce3cc548dd))

## [0.188.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.187.0...v0.188.0) (2026-11-15)


### Features

* **bus:** update policy, quiet moments and the off switch ([#2552](https://github.com/open-artifacts-ai/open-artifacts/issues/2552)) ([#2569](https://github.com/open-artifacts-ai/open-artifacts/issues/2569)) ([57ce574](https://github.com/open-artifacts-ai/open-artifacts/commit/57ce5745e95f9ba1563ab96c04928eca5eb6541a))

## [0.187.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.186.1...v0.187.0) (2026-11-15)


### Features

* **audit:** record bus machine approve and revoke ([#2458](https://github.com/open-artifacts-ai/open-artifacts/issues/2458)) ([#2558](https://github.com/open-artifacts-ai/open-artifacts/issues/2558)) ([fa16075](https://github.com/open-artifacts-ai/open-artifacts/commit/fa16075156696691ee5873ac5dcededa70e8b8db))
* **bus:** fetch, unpack and check the proof of a bus release ([#2552](https://github.com/open-artifacts-ai/open-artifacts/issues/2552)) ([#2565](https://github.com/open-artifacts-ai/open-artifacts/issues/2565)) ([dc2d0e5](https://github.com/open-artifacts-ai/open-artifacts/commit/dc2d0e5001a832f9507777cda3854a3421e7d536))
* **bus:** versioned install folders with a one-step switch ([#2552](https://github.com/open-artifacts-ai/open-artifacts/issues/2552)) ([#2556](https://github.com/open-artifacts-ai/open-artifacts/issues/2556)) ([c97c4cc](https://github.com/open-artifacts-ai/open-artifacts/commit/c97c4cc0a449390991d55fb42e30047630e484d2))
* **comments:** the Decisions tab on the page ([#2381](https://github.com/open-artifacts-ai/open-artifacts/issues/2381) S2) ([#2516](https://github.com/open-artifacts-ai/open-artifacts/issues/2516)) ([20b5450](https://github.com/open-artifacts-ai/open-artifacts/commit/20b54506acb181a5a27e4bb5086c91d5bba06aed))
* **dashboard:** the bell and For you ([#2512](https://github.com/open-artifacts-ai/open-artifacts/issues/2512) slice 1) ([#2515](https://github.com/open-artifacts-ai/open-artifacts/issues/2515)) ([9f1d6a7](https://github.com/open-artifacts-ai/open-artifacts/commit/9f1d6a70110f95b85640153939c09f48df7cc679))


### Bug Fixes

* **comments:** guard mentions of other people's agents ([#2559](https://github.com/open-artifacts-ai/open-artifacts/issues/2559)) ([#2564](https://github.com/open-artifacts-ai/open-artifacts/issues/2564)) ([f54d720](https://github.com/open-artifacts-ai/open-artifacts/commit/f54d720dc14613ebc3afec0aff4506c603019e75))
* **setup:** one setup that survives the restart, keeps the skill and starts private ([#2557](https://github.com/open-artifacts-ai/open-artifacts/issues/2557)) ([#2560](https://github.com/open-artifacts-ai/open-artifacts/issues/2560)) ([f777733](https://github.com/open-artifacts-ai/open-artifacts/commit/f7777338e8df9321422f23fccf7d033a6447c7d4))

## [0.186.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.186.0...v0.186.1) (2026-11-15)


### Bug Fixes

* **bus:** a live session is never told to run the installer ([#2364](https://github.com/open-artifacts-ai/open-artifacts/issues/2364)) ([#2548](https://github.com/open-artifacts-ai/open-artifacts/issues/2548)) ([0ecb9d5](https://github.com/open-artifacts-ai/open-artifacts/commit/0ecb9d5fb9688ee09cc1b68bcd572ef35ac27cb4))
* **viewer:** General access reads Restricted, Anyone at {instance}, Anyone with the link ([#2509](https://github.com/open-artifacts-ai/open-artifacts/issues/2509)) ([#2538](https://github.com/open-artifacts-ai/open-artifacts/issues/2538)) ([eadf0e5](https://github.com/open-artifacts-ai/open-artifacts/commit/eadf0e5701989d01418f7b77702e2024d1a4c138))

## [0.186.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.185.0...v0.186.0) (2026-11-15)


### Features

* **auth:** invited people log in with their own Google account on strong evidence ([#2520](https://github.com/open-artifacts-ai/open-artifacts/issues/2520)) ([#2541](https://github.com/open-artifacts-ai/open-artifacts/issues/2541)) ([0ff181f](https://github.com/open-artifacts-ai/open-artifacts/commit/0ff181ff8bd8d54d4a53673c2a5fdade64abf77f))
* **dashboard:** Login settings, invite rows that say how each person gets in ([#2520](https://github.com/open-artifacts-ai/open-artifacts/issues/2520)) ([#2537](https://github.com/open-artifacts-ai/open-artifacts/issues/2537)) ([8cd540d](https://github.com/open-artifacts-ai/open-artifacts/commit/8cd540dd6d0a5c8fbee96cb019fd966f9b31af92))

## [0.185.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.184.0...v0.185.0) (2026-11-15)


### Features

* **audit:** record risky ask approvals ([#2458](https://github.com/open-artifacts-ai/open-artifacts/issues/2458)) ([#2530](https://github.com/open-artifacts-ai/open-artifacts/issues/2530)) ([c476931](https://github.com/open-artifacts-ai/open-artifacts/commit/c476931874ae4dbe9a06b3e869e6a24917dbece3))

## [0.184.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.183.0...v0.184.0) (2026-11-15)


### Features

* **inbox:** Needs you from open asks ([#2512](https://github.com/open-artifacts-ai/open-artifacts/issues/2512) S1) ([#2525](https://github.com/open-artifacts-ai/open-artifacts/issues/2525)) ([98b26e6](https://github.com/open-artifacts-ai/open-artifacts/commit/98b26e60c9b64fd9faab90badc69a8c2b8bad8c2))

## [0.183.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.182.0...v0.183.0) (2026-11-14)


### Features

* **audit:** audit log by plan on hosted: Business 400 days, Team 30 ([#2458](https://github.com/open-artifacts-ai/open-artifacts/issues/2458)) ([#2528](https://github.com/open-artifacts-ai/open-artifacts/issues/2528)) ([f4893d1](https://github.com/open-artifacts-ai/open-artifacts/commit/f4893d1ea1cade8d4cdf16417885c6914e59f738))
* **audit:** record plan changes, failed payments and cancels ([#2458](https://github.com/open-artifacts-ai/open-artifacts/issues/2458)) ([#2531](https://github.com/open-artifacts-ai/open-artifacts/issues/2531)) ([bb84c35](https://github.com/open-artifacts-ai/open-artifacts/commit/bb84c3589b6f24ce7e3ad6405489bf6a4dbc6d9b))

## [0.182.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.181.0...v0.182.0) (2026-11-14)


### Features

* **shared:** inbox proposals replace machine approvals ([#2512](https://github.com/open-artifacts-ai/open-artifacts/issues/2512)) ([#2522](https://github.com/open-artifacts-ai/open-artifacts/issues/2522)) ([3cc190d](https://github.com/open-artifacts-ai/open-artifacts/commit/3cc190d228a1bb29493ec182666ed2bda31ed60d))

## [0.181.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.180.1...v0.181.0) (2026-11-14)


### Features

* **docs:** versions from the room, with saved and restored frames ([#1100](https://github.com/open-artifacts-ai/open-artifacts/issues/1100)) ([#2495](https://github.com/open-artifacts-ai/open-artifacts/issues/2495)) ([a08633d](https://github.com/open-artifacts-ai/open-artifacts/commit/a08633dfa3a10ea91aeaf0dd265742606a1a019f))
* **shared:** notifications v1 contract: inbox, prefs and push shapes ([#2512](https://github.com/open-artifacts-ai/open-artifacts/issues/2512)) ([#2513](https://github.com/open-artifacts-ai/open-artifacts/issues/2513)) ([9bd8f13](https://github.com/open-artifacts-ai/open-artifacts/commit/9bd8f13aecbcf2bdf329b0b88aae0c71415a87cd))
* **viewer:** comments fit a narrow window ([#2486](https://github.com/open-artifacts-ai/open-artifacts/issues/2486)) ([#2503](https://github.com/open-artifacts-ai/open-artifacts/issues/2503)) ([b11daea](https://github.com/open-artifacts-ai/open-artifacts/commit/b11daea5fbe82d356467bf9ef06071acd40f103c))

## [0.180.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.180.0...v0.180.1) (2026-11-14)


### Bug Fixes

* **landing:** one tagline everywhere ([#2505](https://github.com/open-artifacts-ai/open-artifacts/issues/2505)) ([#2507](https://github.com/open-artifacts-ai/open-artifacts/issues/2507)) ([f6033cf](https://github.com/open-artifacts-ai/open-artifacts/commit/f6033cfd89519e0f224d4ba45a12df59f1c07107))

## [0.180.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.179.0...v0.180.0) (2026-11-14)


### Features

* **viewer:** Tiptap editor for docs with live cursors ([#1100](https://github.com/open-artifacts-ai/open-artifacts/issues/1100)) ([#2115](https://github.com/open-artifacts-ai/open-artifacts/issues/2115)) ([db91de5](https://github.com/open-artifacts-ai/open-artifacts/commit/db91de511a1a9230cb1df097a62be2d00a31929e))

## [0.179.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.178.0...v0.179.0) (2026-11-14)


### Features

* **analytics:** activation events to PostHog, hosted only ([#2479](https://github.com/open-artifacts-ai/open-artifacts/issues/2479)) ([#2494](https://github.com/open-artifacts-ai/open-artifacts/issues/2494)) ([a25c754](https://github.com/open-artifacts-ai/open-artifacts/commit/a25c754bfef4bc1846718f2fa52c4b32ca7c7a1e))

## [0.178.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.177.1...v0.178.0) (2026-11-14)


### Features

* **comments:** keep every pick and name a decider ([#2381](https://github.com/open-artifacts-ai/open-artifacts/issues/2381) S1) ([#2416](https://github.com/open-artifacts-ai/open-artifacts/issues/2416)) ([2e6f5c2](https://github.com/open-artifacts-ai/open-artifacts/commit/2e6f5c21c0ad22033894715640a4f93d86309c09))
* **docs:** the doc route binds DOC_ROOM with access checks ([#1100](https://github.com/open-artifacts-ai/open-artifacts/issues/1100)) ([#2490](https://github.com/open-artifacts-ai/open-artifacts/issues/2490)) ([1db73d6](https://github.com/open-artifacts-ai/open-artifacts/commit/1db73d6aa4d5d00c60acb62140c54569dc96a71b))
* **onboarding:** the five-step Welcome checklist ([#2478](https://github.com/open-artifacts-ai/open-artifacts/issues/2478)) ([#2487](https://github.com/open-artifacts-ai/open-artifacts/issues/2487)) ([b61cbb1](https://github.com/open-artifacts-ai/open-artifacts/commit/b61cbb1e30efbdb6d2706729ee92d79fe4eb3d5d))
* **runtime:** version-gate frame-to-shell fields; the shell drops unknown keys ([#2408](https://github.com/open-artifacts-ai/open-artifacts/issues/2408)) ([#2411](https://github.com/open-artifacts-ai/open-artifacts/issues/2411)) ([d15e6d7](https://github.com/open-artifacts-ai/open-artifacts/commit/d15e6d75843bfed8e1d11f6bca34aa9a7463f279))
* **setup:** naming step and first-page hello comment and ask ([#2482](https://github.com/open-artifacts-ai/open-artifacts/issues/2482)) ([8a0790f](https://github.com/open-artifacts-ai/open-artifacts/commit/8a0790f97c25346083781b947076bd56cae8cc0a))
* **setup:** the agent's first page says hello and asks ([#2477](https://github.com/open-artifacts-ai/open-artifacts/issues/2477)) ([#2481](https://github.com/open-artifacts-ai/open-artifacts/issues/2481)) ([10975d3](https://github.com/open-artifacts-ai/open-artifacts/commit/10975d39fbbc6c2780da3215e386f723e159c450))


### Bug Fixes

* **auth:** a forced Google sign-in counts as fresh again, so Add a passkey stops looping ([#2470](https://github.com/open-artifacts-ai/open-artifacts/issues/2470)) ([#2474](https://github.com/open-artifacts-ai/open-artifacts/issues/2474)) ([b52479b](https://github.com/open-artifacts-ai/open-artifacts/commit/b52479bacd6c8f8665ac403310f021ac00293c31))
* **landing:** agent badges use the product's agent animals ([#2471](https://github.com/open-artifacts-ai/open-artifacts/issues/2471)) ([#2475](https://github.com/open-artifacts-ai/open-artifacts/issues/2475)) ([df92f97](https://github.com/open-artifacts-ai/open-artifacts/commit/df92f97e701c6dd445130eab2616bc2666165d06))
* **landing:** the story's thread no longer overlaps Launch checklist ([#2480](https://github.com/open-artifacts-ai/open-artifacts/issues/2480)) ([#2488](https://github.com/open-artifacts-ai/open-artifacts/issues/2488)) ([a7616b8](https://github.com/open-artifacts-ai/open-artifacts/commit/a7616b8073250ac5ba6a570eeacbf419275095ca))
* **spaces:** hide spaces on hosted Solo, with a way to a plan ([#2472](https://github.com/open-artifacts-ai/open-artifacts/issues/2472)) ([#2483](https://github.com/open-artifacts-ai/open-artifacts/issues/2483)) ([b619612](https://github.com/open-artifacts-ai/open-artifacts/commit/b6196121e6192fa91819f5f188fe46b22622b18b))

## [0.177.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.177.0...v0.177.1) (2026-11-13)


### Bug Fixes

* **landing:** the sign-up buttons say Sign up ([#2467](https://github.com/open-artifacts-ai/open-artifacts/issues/2467)) ([c872543](https://github.com/open-artifacts-ai/open-artifacts/commit/c87254311dd807e9c2ce92b75f4260cb534c8dbb))

## [0.177.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.176.1...v0.177.0) (2026-11-13)


### Features

* **landing:** the bus section is back ([#2457](https://github.com/open-artifacts-ai/open-artifacts/issues/2457)) ([#2459](https://github.com/open-artifacts-ai/open-artifacts/issues/2459)) ([a567fdd](https://github.com/open-artifacts-ai/open-artifacts/commit/a567fddfb97c023d78edf99249ebdd5cfc086dff))

## [0.176.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.176.0...v0.176.1) (2026-11-13)


### Bug Fixes

* **landing:** sample plan weekdays match their dates ([#2453](https://github.com/open-artifacts-ai/open-artifacts/issues/2453)) ([#2454](https://github.com/open-artifacts-ai/open-artifacts/issues/2454)) ([10de21e](https://github.com/open-artifacts-ai/open-artifacts/commit/10de21ea04fdc91dfd984bac4b3d15cd844b9455))

## [0.176.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.175.1...v0.176.0) (2026-11-13)


### Features

* **landing:** the new home page, a scroll story with a before/after hero ([#1457](https://github.com/open-artifacts-ai/open-artifacts/issues/1457)) ([#2139](https://github.com/open-artifacts-ai/open-artifacts/issues/2139)) ([f576bc6](https://github.com/open-artifacts-ai/open-artifacts/commit/f576bc6b35d3dda8b016b1d5f83c1365cf1c7504))

## [0.175.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.175.0...v0.175.1) (2026-11-13)


### Bug Fixes

* **billing:** an install billing has no row for keeps its provisioned Team or Business ([#2455](https://github.com/open-artifacts-ai/open-artifacts/issues/2455)) ([1179ec5](https://github.com/open-artifacts-ai/open-artifacts/commit/1179ec5d90c64116b1ee2390c161e69502afc3f3))
* **bus:** a failed suspend-marker read answers 503 try again, not 500 ([#2447](https://github.com/open-artifacts-ai/open-artifacts/issues/2447)) ([2f4c296](https://github.com/open-artifacts-ai/open-artifacts/commit/2f4c296a91f06282960aaf470c9c421a872aef3e))
* **bus:** an identity-addressed notice reaches its agent when a global agent shares the name ([#2294](https://github.com/open-artifacts-ai/open-artifacts/issues/2294)) ([#2450](https://github.com/open-artifacts-ai/open-artifacts/issues/2450)) ([01c5dc8](https://github.com/open-artifacts-ai/open-artifacts/commit/01c5dc80aade74df36667ad226ce3142e8f6867f))

## [0.175.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.174.0...v0.175.0) (2026-11-13)


### Features

* setup installs and connects the bus as one step ([#2437](https://github.com/open-artifacts-ai/open-artifacts/issues/2437)) ([#2439](https://github.com/open-artifacts-ai/open-artifacts/issues/2439)) ([919c4d9](https://github.com/open-artifacts-ai/open-artifacts/commit/919c4d972289948a340cee9efbffb1ee34be3900))


### Bug Fixes

* **bus:** the event log fixes its mode only when it's wrong ([#2304](https://github.com/open-artifacts-ai/open-artifacts/issues/2304)) ([#2431](https://github.com/open-artifacts-ai/open-artifacts/issues/2431)) ([923e33f](https://github.com/open-artifacts-ai/open-artifacts/commit/923e33fed7296e367d2deb83822c0c964514e6db))
* **bus:** the Linux lock check counts only real lock types ([#2307](https://github.com/open-artifacts-ai/open-artifacts/issues/2307)) ([#2432](https://github.com/open-artifacts-ai/open-artifacts/issues/2432)) ([8e96cf2](https://github.com/open-artifacts-ai/open-artifacts/commit/8e96cf2a234177d29a78746b9ee9f5ea4814ac23))
* **share:** the storage permission is the viewer's own data ([#2441](https://github.com/open-artifacts-ai/open-artifacts/issues/2441)) ([#2442](https://github.com/open-artifacts-ai/open-artifacts/issues/2442)) ([06d37e7](https://github.com/open-artifacts-ai/open-artifacts/commit/06d37e71bff8eed03aa7d309019308101c9e3c0d))

## [0.174.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.173.0...v0.174.0) (2026-11-13)


### Features

* llms.txt tells agents about the bus ([#2424](https://github.com/open-artifacts-ai/open-artifacts/issues/2424)) ([#2429](https://github.com/open-artifacts-ai/open-artifacts/issues/2429)) ([0838952](https://github.com/open-artifacts-ai/open-artifacts/commit/0838952c739f3ccabf8c97519bd0f19b72247db3))

## [0.173.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.172.0...v0.173.0) (2026-11-13)


### Features

* **bus-cli:** a second bus home on one machine leaves every session's settings alone ([#2425](https://github.com/open-artifacts-ai/open-artifacts/issues/2425)) ([#2427](https://github.com/open-artifacts-ai/open-artifacts/issues/2427)) ([16ede08](https://github.com/open-artifacts-ai/open-artifacts/commit/16ede086fc2671271585cf4429695b6f74c7edd7))
* **onboarding:** Welcome page, live checklist, first open and plan chip ([#2287](https://github.com/open-artifacts-ai/open-artifacts/issues/2287)) ([#2405](https://github.com/open-artifacts-ai/open-artifacts/issues/2405)) ([15538ba](https://github.com/open-artifacts-ai/open-artifacts/commit/15538ba45f1c153d0db5b4df862f4ccc6994a156))
* **viewer:** the comments pane drags to 900px ([#2418](https://github.com/open-artifacts-ai/open-artifacts/issues/2418)) ([#2420](https://github.com/open-artifacts-ai/open-artifacts/issues/2420)) ([588c9a7](https://github.com/open-artifacts-ai/open-artifacts/commit/588c9a78211a3f0b96e19125dd34552c8d3b3f6f))


### Bug Fixes

* Log in / Log out / login wording across user-facing copy ([#2356](https://github.com/open-artifacts-ai/open-artifacts/issues/2356)) ([#2401](https://github.com/open-artifacts-ai/open-artifacts/issues/2401)) ([daecd04](https://github.com/open-artifacts-ai/open-artifacts/commit/daecd040376f226298c03d4eb151ec31cee1e06f))
* **onboarding:** the provisioner's self-test page doesn't count as a first artifact or block the Welcome ([#2422](https://github.com/open-artifacts-ai/open-artifacts/issues/2422)) ([#2423](https://github.com/open-artifacts-ai/open-artifacts/issues/2423)) ([6468cf9](https://github.com/open-artifacts-ai/open-artifacts/commit/6468cf9557f99332291309031ecc92ebb98cc103))

## [0.172.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.171.0...v0.172.0) (2026-11-13)


### Features

* **billing:** Business is contact-only; no self-serve Business checkout ([#2404](https://github.com/open-artifacts-ai/open-artifacts/issues/2404)) ([#2407](https://github.com/open-artifacts-ai/open-artifacts/issues/2407)) ([8161a47](https://github.com/open-artifacts-ai/open-artifacts/commit/8161a473bead470d92f34335404424d64fc67fc8))
* **comments:** passkey approval on dangerous ask cards ([#2263](https://github.com/open-artifacts-ai/open-artifacts/issues/2263)) ([#2264](https://github.com/open-artifacts-ai/open-artifacts/issues/2264)) ([7d08f79](https://github.com/open-artifacts-ai/open-artifacts/commit/7d08f79a7ea15024d94ef21ade9ba75c4855b165))
* **comments:** show a link's host after its label on touch ([#2348](https://github.com/open-artifacts-ai/open-artifacts/issues/2348)) ([#2399](https://github.com/open-artifacts-ai/open-artifacts/issues/2399)) ([d83064a](https://github.com/open-artifacts-ai/open-artifacts/commit/d83064a14b4e6e284ea09a23921c08755fe94901))
* **docs:** the collaborative doc room Durable Object, core ([#1100](https://github.com/open-artifacts-ai/open-artifacts/issues/1100)) ([#2154](https://github.com/open-artifacts-ai/open-artifacts/issues/2154)) ([641651c](https://github.com/open-artifacts-ai/open-artifacts/commit/641651c602b8d11ac61667a4c183ebc2a3b441de))
* **onboarding:** a new hosted instance opens on a Welcome artifact ([#2287](https://github.com/open-artifacts-ai/open-artifacts/issues/2287)) ([#2403](https://github.com/open-artifacts-ai/open-artifacts/issues/2403)) ([80334cf](https://github.com/open-artifacts-ai/open-artifacts/commit/80334cf9855366c80931475151083531b2dad8b6))


### Bug Fixes

* **bus:** a purged agent's rename-limit rows go with it ([#2318](https://github.com/open-artifacts-ai/open-artifacts/issues/2318)) ([#2402](https://github.com/open-artifacts-ai/open-artifacts/issues/2402)) ([43a2ef0](https://github.com/open-artifacts-ai/open-artifacts/commit/43a2ef03bf8a42b6a22c3bf9b6b1669093adbed9))
* **comments:** harden pin badges in the frame; the pin box follows its flag on scroll ([#2388](https://github.com/open-artifacts-ai/open-artifacts/issues/2388), [#2386](https://github.com/open-artifacts-ai/open-artifacts/issues/2386)) ([#2406](https://github.com/open-artifacts-ai/open-artifacts/issues/2406)) ([2bb3233](https://github.com/open-artifacts-ai/open-artifacts/commit/2bb3233720196689a581a58e0573bb39e90b9a93))
* **comments:** plan-gate comment writes and show billing copy ([#682](https://github.com/open-artifacts-ai/open-artifacts/issues/682)) ([#2398](https://github.com/open-artifacts-ai/open-artifacts/issues/2398)) ([560c423](https://github.com/open-artifacts-ai/open-artifacts/commit/560c42363aae6b1567f29febb7dd1deec5db6047))

## [0.171.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.170.0...v0.171.0) (2026-11-13)


### Features

* **bus:** a suspended hosted install refuses bus connects at once (cloud [#228](https://github.com/open-artifacts-ai/open-artifacts/issues/228)) ([#2387](https://github.com/open-artifacts-ai/open-artifacts/issues/2387)) ([53d501d](https://github.com/open-artifacts-ai/open-artifacts/commit/53d501d609ff180f6d88e80012fba9863c3df169))


### Bug Fixes

* **bus-cli:** install waits for a slow daemon start instead of reporting a failure ([#2358](https://github.com/open-artifacts-ai/open-artifacts/issues/2358)) ([#2392](https://github.com/open-artifacts-ai/open-artifacts/issues/2392)) ([a2ac4c9](https://github.com/open-artifacts-ai/open-artifacts/commit/a2ac4c9534d7d7d362fe5db182b16e0644e827b4))
* **bus:** a harness default name counts as default only for its own kind ([#2318](https://github.com/open-artifacts-ai/open-artifacts/issues/2318)) ([#2395](https://github.com/open-artifacts-ai/open-artifacts/issues/2395)) ([f41f1c7](https://github.com/open-artifacts-ai/open-artifacts/commit/f41f1c7c51a17a080b71cde6beb305f1d53185c4))
* **bus:** the MCP adapter re-attaches after a daemon restart instead of saying to install ([#2364](https://github.com/open-artifacts-ai/open-artifacts/issues/2364)) ([#2393](https://github.com/open-artifacts-ai/open-artifacts/issues/2393)) ([357f5f9](https://github.com/open-artifacts-ai/open-artifacts/commit/357f5f9cdc29fb5a7306e29c12d495db6d30d638))
* **release:** refuse a tag on an empty release commit; never re-arm a landed release PR ([#2379](https://github.com/open-artifacts-ai/open-artifacts/issues/2379)) ([#2397](https://github.com/open-artifacts-ai/open-artifacts/issues/2397)) ([cd2efae](https://github.com/open-artifacts-ai/open-artifacts/commit/cd2efae1ca3729aa9d0746131464134ff1489357))

## [0.170.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.169.1...v0.170.0) (2026-11-13)


### Features

* **comments:** bubble pins and click-to-comment on images and PDFs ([#2019](https://github.com/open-artifacts-ai/open-artifacts/issues/2019)) ([#2385](https://github.com/open-artifacts-ai/open-artifacts/issues/2385)) ([dc185ef](https://github.com/open-artifacts-ai/open-artifacts/commit/dc185ef4944a67a56d640b272480b9444bb540ad))

## [0.169.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.169.0...v0.169.1) (2026-11-13)


### Bug Fixes

* **bus:** log when an away Codex thread can't be woken because the app unloaded it ([#2343](https://github.com/open-artifacts-ai/open-artifacts/issues/2343)) ([#2382](https://github.com/open-artifacts-ai/open-artifacts/issues/2382)) ([2b936ea](https://github.com/open-artifacts-ai/open-artifacts/commit/2b936eac2a33ccb480b96996e83559e37663a6a0))

## [0.169.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.168.0...v0.169.0) (2026-11-13)


### Features

* **bus:** sdk-cli sessions never register; harness-chosen names are kept ([#2311](https://github.com/open-artifacts-ai/open-artifacts/issues/2311)) ([#2315](https://github.com/open-artifacts-ai/open-artifacts/issues/2315)) ([cba4028](https://github.com/open-artifacts-ai/open-artifacts/commit/cba402865134a813d9c8e228280864de9de0e4b5))


### Bug Fixes

* **bus:** /bus/connect is rate-limited per IP before the token lookup ([#2359](https://github.com/open-artifacts-ai/open-artifacts/issues/2359)) ([#2362](https://github.com/open-artifacts-ai/open-artifacts/issues/2362)) ([2dd8c53](https://github.com/open-artifacts-ai/open-artifacts/commit/2dd8c53b56035ec24d498b4d93aa9b02b233a2e0))

## [0.168.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.167.0...v0.168.0) (2026-11-12)


### Features

* **billing:** the Price row shows the interval and renewal date ([#2135](https://github.com/open-artifacts-ai/open-artifacts/issues/2135)) ([#2372](https://github.com/open-artifacts-ai/open-artifacts/issues/2372)) ([479681c](https://github.com/open-artifacts-ai/open-artifacts/commit/479681cf536b9011eccf37a86e5c35b85998ac10))

## [0.167.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.166.0...v0.167.0) (2026-11-12)


### Features

* **billing:** a Solo that paid in its free days sees Manage billing, not Pay ([#2138](https://github.com/open-artifacts-ai/open-artifacts/issues/2138)) ([#2346](https://github.com/open-artifacts-ai/open-artifacts/issues/2346)) ([1603c43](https://github.com/open-artifacts-ai/open-artifacts/commit/1603c435bf8e936311aaf5ce59b15030baf74f67))

## [0.166.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.165.0...v0.166.0) (2026-11-12)


### Features

* **comments:** @-mentions show as pills inside the comment box ([#2317](https://github.com/open-artifacts-ai/open-artifacts/issues/2317)) ([#2339](https://github.com/open-artifacts-ai/open-artifacts/issues/2339)) ([5e39b24](https://github.com/open-artifacts-ai/open-artifacts/commit/5e39b24bd2697d3e7312ef25f3700f9996ca090f))
* **comments:** render a safe markdown subset in comment bodies ([#2338](https://github.com/open-artifacts-ai/open-artifacts/issues/2338)) ([#2340](https://github.com/open-artifacts-ai/open-artifacts/issues/2340)) ([cab83ec](https://github.com/open-artifacts-ai/open-artifacts/commit/cab83eca2234210f605fb8ffc4f0443c22f55226))

## [0.165.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.164.0...v0.165.0) (2026-11-12)


### Features

* **settings:** Security section, passkeys and approval switches ([#2263](https://github.com/open-artifacts-ai/open-artifacts/issues/2263)) ([#2334](https://github.com/open-artifacts-ai/open-artifacts/issues/2334)) ([a492b2b](https://github.com/open-artifacts-ai/open-artifacts/commit/a492b2b2288d36e477c7328ca7590525c0b971ba))

## [0.164.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.163.0...v0.164.0) (2026-11-12)


### Features

* **billing:** a failed extra-creator charge shows a notice ([#2246](https://github.com/open-artifacts-ai/open-artifacts/issues/2246)) ([#2345](https://github.com/open-artifacts-ai/open-artifacts/issues/2345)) ([e8a9cad](https://github.com/open-artifacts-ai/open-artifacts/commit/e8a9cad37a94b35e9e0e05bea4436741f6e20bed))
* **passkeys:** register passkeys and passkey settings ([#2263](https://github.com/open-artifacts-ai/open-artifacts/issues/2263) A) ([#2329](https://github.com/open-artifacts-ai/open-artifacts/issues/2329)) ([dc3a6c8](https://github.com/open-artifacts-ai/open-artifacts/commit/dc3a6c8b88397e33829f8de0f12dbbf7b8ef5f6a))


### Bug Fixes

* **comments:** ask cards show the comment body ([#2344](https://github.com/open-artifacts-ai/open-artifacts/issues/2344)) ([#2347](https://github.com/open-artifacts-ai/open-artifacts/issues/2347)) ([616c0bd](https://github.com/open-artifacts-ai/open-artifacts/commit/616c0bdca65eadb007fad8152ab22a49d2fe7c78))
* **settings:** the agent setup prompt is one line ([#2352](https://github.com/open-artifacts-ai/open-artifacts/issues/2352)) ([#2353](https://github.com/open-artifacts-ai/open-artifacts/issues/2353)) ([81214c9](https://github.com/open-artifacts-ai/open-artifacts/commit/81214c9ca942206f9d295e5f06472d87c4829047))

## [0.163.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.162.2...v0.163.0) (2026-11-12)


### Features

* **billing:** a hosted install with no plan says paid plans open soon ([#2326](https://github.com/open-artifacts-ai/open-artifacts/issues/2326)) ([#2328](https://github.com/open-artifacts-ai/open-artifacts/issues/2328)) ([1d17861](https://github.com/open-artifacts-ai/open-artifacts/commit/1d17861c546a2caea27e77ad4121950b57c60764))
* **bus:** an away agent with a harness default name expires after an hour ([#2311](https://github.com/open-artifacts-ai/open-artifacts/issues/2311)) ([#2314](https://github.com/open-artifacts-ai/open-artifacts/issues/2314)) ([66b510b](https://github.com/open-artifacts-ai/open-artifacts/commit/66b510bb8520f19203ec64dcc4e54531fdb29e31))
* **comments:** post and remove show at once, roll back on error (user request) ([#2321](https://github.com/open-artifacts-ai/open-artifacts/issues/2321)) ([28986ba](https://github.com/open-artifacts-ai/open-artifacts/commit/28986ba714742812795594e39645c653cd542d2f))


### Bug Fixes

* **bus:** a Codex ack is saved only once the hub has it; queue timeout 30 s ([#2198](https://github.com/open-artifacts-ai/open-artifacts/issues/2198), [#2181](https://github.com/open-artifacts-ai/open-artifacts/issues/2181)) ([#2302](https://github.com/open-artifacts-ai/open-artifacts/issues/2302)) ([0dee462](https://github.com/open-artifacts-ai/open-artifacts/commit/0dee462d720ec9baec7d2729dbb0274b9a4d21c8))
* **comments:** clicking away or closing comments clears an unsent selection (user request) ([#2319](https://github.com/open-artifacts-ai/open-artifacts/issues/2319)) ([9d531ff](https://github.com/open-artifacts-ai/open-artifacts/commit/9d531fffcb4d649542696f0f8215a173300b14d3))
* **comments:** no gray band under the phone comments sheet (user report) ([#2316](https://github.com/open-artifacts-ai/open-artifacts/issues/2316)) ([55709f9](https://github.com/open-artifacts-ai/open-artifacts/commit/55709f9005be92ea888419c3bd1aac8d5d9fb257))

## [0.162.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.162.1...v0.162.2) (2026-11-12)


### Bug Fixes

* **comments:** remove an agent from a thread without a confirm (user request) ([#2310](https://github.com/open-artifacts-ai/open-artifacts/issues/2310)) ([8d59732](https://github.com/open-artifacts-ai/open-artifacts/commit/8d597327445f3844ab4b33cc7026f0449673f636))
* **comments:** the top of a comment shows every agent it notified, and no held flash (user report) ([#2312](https://github.com/open-artifacts-ai/open-artifacts/issues/2312)) ([162b983](https://github.com/open-artifacts-ai/open-artifacts/commit/162b983636f2bef72937b51019e4b8715467c04a))

## [0.162.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.162.0...v0.162.1) (2026-11-12)


### Bug Fixes

* **bus:** a Codex restore is logged and survives a slow ps ([#2202](https://github.com/open-artifacts-ai/open-artifacts/issues/2202), [#2297](https://github.com/open-artifacts-ai/open-artifacts/issues/2297)) ([#2301](https://github.com/open-artifacts-ai/open-artifacts/issues/2301)) ([3ecbccc](https://github.com/open-artifacts-ai/open-artifacts/commit/3ecbcccd61d3942ac390e8c92b87102e7379fa71))
* **bus:** a linked session stays linked through a reconnect and a slow lookup ([#2110](https://github.com/open-artifacts-ai/open-artifacts/issues/2110)) ([#2289](https://github.com/open-artifacts-ai/open-artifacts/issues/2289)) ([14a3994](https://github.com/open-artifacts-ai/open-artifacts/commit/14a3994b47fb86b270da227eec07797488bcfa99))
* **bus:** a notice addressed to an identity reaches only that identity ([#2238](https://github.com/open-artifacts-ai/open-artifacts/issues/2238)) ([#2293](https://github.com/open-artifacts-ai/open-artifacts/issues/2293)) ([63824c1](https://github.com/open-artifacts-ai/open-artifacts/commit/63824c19e5eb2c278d2463d9c4fd4bfedc6c6ab6))
* **bus:** a slow process read is retried, never read as not Codex ([#2288](https://github.com/open-artifacts-ai/open-artifacts/issues/2288)) ([#2291](https://github.com/open-artifacts-ai/open-artifacts/issues/2291)) ([b993f4e](https://github.com/open-artifacts-ai/open-artifacts/commit/b993f4ea0b176a00a1769d2124124685e28307c8))
* **bus:** the event log never follows a swapped or linked logs path ([#2159](https://github.com/open-artifacts-ai/open-artifacts/issues/2159), [#2160](https://github.com/open-artifacts-ai/open-artifacts/issues/2160)) ([#2303](https://github.com/open-artifacts-ai/open-artifacts/issues/2303)) ([69e29e0](https://github.com/open-artifacts-ai/open-artifacts/commit/69e29e02c46b7255709f56cfe28fdb4a937b3d4b))
* **comments:** focusField's cleanup survives a torn-down page ([#2300](https://github.com/open-artifacts-ai/open-artifacts/issues/2300)) ([a5b64d9](https://github.com/open-artifacts-ai/open-artifacts/commit/a5b64d95111449266b47e3a87b9fe7198fbb8bcc))
* **release:** a held prod deploy fails the release run ([#2257](https://github.com/open-artifacts-ai/open-artifacts/issues/2257)) ([#2296](https://github.com/open-artifacts-ai/open-artifacts/issues/2296)) ([4257adb](https://github.com/open-artifacts-ai/open-artifacts/commit/4257adb3bd7fa82ac4858ff5a8d3986af008e319))

## [0.162.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.161.1...v0.162.0) (2026-11-12)


### Features

* **directory:** tell admins which roles group sync puts back after Team → Business ([#2150](https://github.com/open-artifacts-ai/open-artifacts/issues/2150)) ([#2268](https://github.com/open-artifacts-ai/open-artifacts/issues/2268)) ([b8de368](https://github.com/open-artifacts-ai/open-artifacts/commit/b8de3681042dfd3636c96dbd8546bfc091c27cb4))


### Bug Fixes

* **comments:** a reply notice the hub drops gives back its spend ([#2197](https://github.com/open-artifacts-ai/open-artifacts/issues/2197)) ([#2270](https://github.com/open-artifacts-ai/open-artifacts/issues/2270)) ([2b4acce](https://github.com/open-artifacts-ai/open-artifacts/commit/2b4acce6ebb18a1e7e512ea783caf449e532297e))
* **comments:** one face stack, mark a11y and give-way ([#2247](https://github.com/open-artifacts-ai/open-artifacts/issues/2247)) ([#2266](https://github.com/open-artifacts-ai/open-artifacts/issues/2266)) ([8602a05](https://github.com/open-artifacts-ai/open-artifacts/commit/8602a059659a233ee75e4f2237002ed22bae9cb3))
* **comments:** pill and composer respect the action row and iOS keyboard ([#2239](https://github.com/open-artifacts-ai/open-artifacts/issues/2239)) ([#2265](https://github.com/open-artifacts-ai/open-artifacts/issues/2265)) ([30f723f](https://github.com/open-artifacts-ai/open-artifacts/commit/30f723fa657d57f638a1221cbbde0dd3b5ef65aa))
* **comments:** viewport follow-ups from [#2265](https://github.com/open-artifacts-ai/open-artifacts/issues/2265) review ([#2267](https://github.com/open-artifacts-ai/open-artifacts/issues/2267)) ([#2273](https://github.com/open-artifacts-ai/open-artifacts/issues/2273)) ([80e7061](https://github.com/open-artifacts-ai/open-artifacts/commit/80e7061da1d6804b4a9202e3fafb61bf37367535))
* **names:** broader phrasings that read as an agent ([#1894](https://github.com/open-artifacts-ai/open-artifacts/issues/1894)) ([#2274](https://github.com/open-artifacts-ai/open-artifacts/issues/2274)) ([11daa0b](https://github.com/open-artifacts-ai/open-artifacts/commit/11daa0ba016efbc75b06c369f68fbd2cbad762a0))

## [0.161.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.161.0...v0.161.1) (2026-11-12)


### Bug Fixes

* **migrations:** restore 0031 to the bytes already deployed ([#2256](https://github.com/open-artifacts-ai/open-artifacts/issues/2256)) ([30ac2f8](https://github.com/open-artifacts-ai/open-artifacts/commit/30ac2f8aed05ca33647d05d9e4ae602bcdf90f54))

## [0.161.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.160.0...v0.161.0) (2026-11-12)


### Features

* **comments:** who's in a thread, at its top, with × per agent ([#2174](https://github.com/open-artifacts-ai/open-artifacts/issues/2174)) ([#2185](https://github.com/open-artifacts-ai/open-artifacts/issues/2185)) ([1f56212](https://github.com/open-artifacts-ai/open-artifacts/commit/1f56212186851e81d8b7bb23985f8203bee58910))


### Bug Fixes

* **test:** guard meta-test works when the repo is cloned under /tmp ([#2253](https://github.com/open-artifacts-ai/open-artifacts/issues/2253)) ([854c834](https://github.com/open-artifacts-ai/open-artifacts/commit/854c834dcaab48d87a2df0020564af5697be6efc))

## [0.160.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.159.0...v0.160.0) (2026-11-12)


### Features

* **billing:** billing turns yearly Team and Business on per environment (yearlyTeamBusiness) ([#2251](https://github.com/open-artifacts-ai/open-artifacts/issues/2251)) ([47d1b4a](https://github.com/open-artifacts-ai/open-artifacts/commit/47d1b4a9f9b896f7cb083003707f34a9a8be09f4))
* **comments:** delivery shows as marks on the chip and faces in the header ([#2229](https://github.com/open-artifacts-ai/open-artifacts/issues/2229)) ([#2243](https://github.com/open-artifacts-ai/open-artifacts/issues/2243)) ([65a2819](https://github.com/open-artifacts-ai/open-artifacts/commit/65a2819c4cbb846b890d661dd83d73e456239154))


### Bug Fixes

* **settings:** a Team owner can disconnect a leftover Google Workspace grant in Connections ([#2149](https://github.com/open-artifacts-ai/open-artifacts/issues/2149)) ([#2245](https://github.com/open-artifacts-ai/open-artifacts/issues/2245)) ([c0b0f02](https://github.com/open-artifacts-ai/open-artifacts/commit/c0b0f029c75269013dfa4672fe698e6a636d9f13))

## [0.159.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.158.0...v0.159.0) (2026-11-12)


### Features

* **billing:** Directory sync is Business only ([#2113](https://github.com/open-artifacts-ai/open-artifacts/issues/2113)) ([#2169](https://github.com/open-artifacts-ai/open-artifacts/issues/2169)) ([117fbbd](https://github.com/open-artifacts-ai/open-artifacts/commit/117fbbdab03a6deb25b40544f2037b4a1084c384))
* **billing:** monthly Team and Business checkout sends the creator count ([#2123](https://github.com/open-artifacts-ai/open-artifacts/issues/2123)) ([#2206](https://github.com/open-artifacts-ai/open-artifacts/issues/2206)) ([d11c3f8](https://github.com/open-artifacts-ai/open-artifacts/commit/d11c3f8988cc81b3500921f9693ac68cb14eb8cc))
* **bus:** withdraw notices held for an agent removed from a thread ([#2175](https://github.com/open-artifacts-ai/open-artifacts/issues/2175), hub half) ([#2183](https://github.com/open-artifacts-ai/open-artifacts/issues/2183)) ([62822f2](https://github.com/open-artifacts-ai/open-artifacts/commit/62822f22af08894c8b3a771f6976521d792f5c07))
* **comments:** new replies show as they arrive ([#2179](https://github.com/open-artifacts-ai/open-artifacts/issues/2179)) ([#2209](https://github.com/open-artifacts-ai/open-artifacts/issues/2209)) ([3d19d62](https://github.com/open-artifacts-ai/open-artifacts/commit/3d19d629c60a02b897bf4e26b5e55feb9f61147a))
* **comments:** removing an agent withdraws its held notices ([#2175](https://github.com/open-artifacts-ai/open-artifacts/issues/2175)) ([#2195](https://github.com/open-artifacts-ai/open-artifacts/issues/2195)) ([a0f307a](https://github.com/open-artifacts-ai/open-artifacts/commit/a0f307a87b96a7579c1fe276010661022cbff259))
* **comments:** the composer is an outlined field that grows ([#2234](https://github.com/open-artifacts-ai/open-artifacts/issues/2234)) ([#2242](https://github.com/open-artifacts-ai/open-artifacts/issues/2242)) ([3f644cb](https://github.com/open-artifacts-ai/open-artifacts/commit/3f644cb6c4374ed4f07c514cc99c86b685562514))
* **docs:** Shift+Enter line breaks (hardBreak) ([#2178](https://github.com/open-artifacts-ai/open-artifacts/issues/2178)) ([#2214](https://github.com/open-artifacts-ai/open-artifacts/issues/2214)) ([462bff6](https://github.com/open-artifacts-ai/open-artifacts/commit/462bff6daafeea34ed9d7d6cc4e4243849727476))
* **hosted:** SIGNUPS_ENABLED=invite in the contract ([#2133](https://github.com/open-artifacts-ai/open-artifacts/issues/2133)) ([#2212](https://github.com/open-artifacts-ai/open-artifacts/issues/2212)) ([c6b180d](https://github.com/open-artifacts-ai/open-artifacts/commit/c6b180d303ebb772e5702febcf44dba12042d8bb))
* **settings:** yearly Team and Business prices behind one flag ([#2007](https://github.com/open-artifacts-ai/open-artifacts/issues/2007)) ([#2057](https://github.com/open-artifacts-ai/open-artifacts/issues/2057)) ([1511309](https://github.com/open-artifacts-ai/open-artifacts/commit/1511309e1684a5d9896877cee46a9a2a83b04c49))
* **setup:** --uninstall --check lists what to remove; uninstall doc ([#2104](https://github.com/open-artifacts-ai/open-artifacts/issues/2104)) ([#2219](https://github.com/open-artifacts-ai/open-artifacts/issues/2219)) ([244bdd0](https://github.com/open-artifacts-ai/open-artifacts/commit/244bdd01f480c9b66c31df5dfaff52525b0db32c))


### Bug Fixes

* **bus-cli:** help works; OpenCode restarts only on change; purge removes empty leftovers ([#2105](https://github.com/open-artifacts-ai/open-artifacts/issues/2105), [#2106](https://github.com/open-artifacts-ai/open-artifacts/issues/2106)) ([#2221](https://github.com/open-artifacts-ai/open-artifacts/issues/2221)) ([a979596](https://github.com/open-artifacts-ai/open-artifacts/commit/a979596a1cc65781d2c4916cf39dbd2c8e32bc81))
* **bus-cli:** install never touches the real service under another HOME; the unit's PATH is minimal ([#2099](https://github.com/open-artifacts-ai/open-artifacts/issues/2099), [#2105](https://github.com/open-artifacts-ai/open-artifacts/issues/2105)) ([#2216](https://github.com/open-artifacts-ai/open-artifacts/issues/2216)) ([3588f93](https://github.com/open-artifacts-ai/open-artifacts/commit/3588f93c97f00a38e92fd9c7717e4553392b140a))
* **bus-cli:** plugin install lows from the [#2164](https://github.com/open-artifacts-ai/open-artifacts/issues/2164) review ([#2165](https://github.com/open-artifacts-ai/open-artifacts/issues/2165)) ([#2215](https://github.com/open-artifacts-ai/open-artifacts/issues/2215)) ([95346dc](https://github.com/open-artifacts-ai/open-artifacts/commit/95346dc336aaedbbe60407cbab82a336679d0729))
* **bus:** withdrawHeld is idempotent and also withdraws ask-answered notices ([#2211](https://github.com/open-artifacts-ai/open-artifacts/issues/2211), [#2205](https://github.com/open-artifacts-ai/open-artifacts/issues/2205)) ([#2241](https://github.com/open-artifacts-ai/open-artifacts/issues/2241)) ([72912e8](https://github.com/open-artifacts-ai/open-artifacts/commit/72912e88ac7871e33cab6c76a0dc6179f07a4849))
* **comments:** an ask's answer reaches only the agent that asked ([#2224](https://github.com/open-artifacts-ai/open-artifacts/issues/2224)) ([#2236](https://github.com/open-artifacts-ai/open-artifacts/issues/2236)) ([550982c](https://github.com/open-artifacts-ai/open-artifacts/commit/550982ca58867527ee5b0597c17a48d45ad4ca63))
* **comments:** removing an agent also withdraws its ask's answer notice, with one retry ([#2240](https://github.com/open-artifacts-ai/open-artifacts/issues/2240)) ([#2244](https://github.com/open-artifacts-ai/open-artifacts/issues/2244)) ([62f3845](https://github.com/open-artifacts-ai/open-artifacts/commit/62f384537352b86fb6b22d872ed74a141f15892a))
* connect-card and test-guard follow-ups ([#2193](https://github.com/open-artifacts-ai/open-artifacts/issues/2193), [#2207](https://github.com/open-artifacts-ai/open-artifacts/issues/2207)) ([#2217](https://github.com/open-artifacts-ai/open-artifacts/issues/2217)) ([cecdb88](https://github.com/open-artifacts-ai/open-artifacts/commit/cecdb88681327deb3a71374dfe1bb905e7f53001))
* **dashboard:** the Create dialog times out a hung create and offers Retry ([#2152](https://github.com/open-artifacts-ai/open-artifacts/issues/2152)) ([#2222](https://github.com/open-artifacts-ai/open-artifacts/issues/2222)) ([622e2c4](https://github.com/open-artifacts-ai/open-artifacts/commit/622e2c4d36665d966c1ef3bb0684c69e881abc7c))
* **dashboard:** the scrolling main is positioned, so hidden text can't stretch the page ([#2191](https://github.com/open-artifacts-ai/open-artifacts/issues/2191)) ([#2203](https://github.com/open-artifacts-ai/open-artifacts/issues/2203)) ([65083b7](https://github.com/open-artifacts-ai/open-artifacts/commit/65083b75453d287601e8b766567ba25363da85b2))
* **settings:** a past-due or paused Solo with no customer gets the Pay buttons ([#2137](https://github.com/open-artifacts-ai/open-artifacts/issues/2137)) ([#2233](https://github.com/open-artifacts-ai/open-artifacts/issues/2233)) ([f7056cd](https://github.com/open-artifacts-ai/open-artifacts/commit/f7056cdd19d99c4554d8a04a870b2953afb8e081))
* **spaces:** Team and trial can remove Every space mappings; show the higher role ([#2176](https://github.com/open-artifacts-ai/open-artifacts/issues/2176)) ([#2180](https://github.com/open-artifacts-ai/open-artifacts/issues/2180)) ([0ec4c8e](https://github.com/open-artifacts-ai/open-artifacts/commit/0ec4c8e6a785aef81e5eb7068ec12de1649a55c1))
* **storage:** retry transient R2 errors; a retryable error if they persist ([#2218](https://github.com/open-artifacts-ai/open-artifacts/issues/2218)) ([#2223](https://github.com/open-artifacts-ai/open-artifacts/issues/2223)) ([1dd47af](https://github.com/open-artifacts-ai/open-artifacts/commit/1dd47af9e199d35d92ca3aae55adf3b87c12e70d))
* **viewer:** full screen is back to floating controls, as a compact group ([#2189](https://github.com/open-artifacts-ai/open-artifacts/issues/2189)) ([#2196](https://github.com/open-artifacts-ai/open-artifacts/issues/2196)) ([b3d19cd](https://github.com/open-artifacts-ai/open-artifacts/commit/b3d19cd90a325708c991418a888d682a99e13c4c))
* **viewer:** the page never scrolls past the app ([#2172](https://github.com/open-artifacts-ai/open-artifacts/issues/2172)) ([#2184](https://github.com/open-artifacts-ai/open-artifacts/issues/2184)) ([00e2cd5](https://github.com/open-artifacts-ai/open-artifacts/commit/00e2cd5535f4ad0033da0186b2f874a31c99045c))

## [0.158.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.157.0...v0.158.0) (2026-11-11)


### Features

* **billing:** checkout takes a yearly interval and seats for Team and Business ([#2144](https://github.com/open-artifacts-ai/open-artifacts/issues/2144)) ([8f05ee3](https://github.com/open-artifacts-ai/open-artifacts/commit/8f05ee3143e07ea90cef23837093998604309040))
* **bus-cli:** oa-bus install sets up the Open Artifacts Claude Code plugins ([#2095](https://github.com/open-artifacts-ai/open-artifacts/issues/2095)) ([#2164](https://github.com/open-artifacts-ai/open-artifacts/issues/2164)) ([e020f46](https://github.com/open-artifacts-ai/open-artifacts/commit/e020f463cbc9bad6f74f52e6fc2ee6d0976f8880))
* **comments:** the reply box shows the thread's agents, removable ([#2035](https://github.com/open-artifacts-ai/open-artifacts/issues/2035)) ([#2059](https://github.com/open-artifacts-ai/open-artifacts/issues/2059)) ([258029f](https://github.com/open-artifacts-ai/open-artifacts/commit/258029fb1816efc14fd98db0dd09b03b4cec0513))
* **connect:** connect cards for pi, oh-my-pi, Hermes and OpenClaw ([#2103](https://github.com/open-artifacts-ai/open-artifacts/issues/2103)) ([#2170](https://github.com/open-artifacts-ai/open-artifacts/issues/2170)) ([01f13ed](https://github.com/open-artifacts-ai/open-artifacts/commit/01f13ed54c3dbade928aa1e84e85c5abe1157f78))
* **docs:** agent edit operations ([#1100](https://github.com/open-artifacts-ai/open-artifacts/issues/1100)) ([#2094](https://github.com/open-artifacts-ai/open-artifacts/issues/2094)) ([72686bf](https://github.com/open-artifacts-ai/open-artifacts/commit/72686bf7c4741ba9d4ff2ca25cd92469a7ed1e26))
* **viewer:** agent faces in the version list ([#2118](https://github.com/open-artifacts-ai/open-artifacts/issues/2118), item 11) ([#2151](https://github.com/open-artifacts-ai/open-artifacts/issues/2151)) ([b52b097](https://github.com/open-artifacts-ai/open-artifacts/commit/b52b097c4df3e6544c60a592e1014ac3cde0ccdf))
* **viewer:** title bar, Comment bubble, ask cards, version faces and banner match the prototype ([#2118](https://github.com/open-artifacts-ai/open-artifacts/issues/2118), part 2) ([#2148](https://github.com/open-artifacts-ai/open-artifacts/issues/2148)) ([82d2ee5](https://github.com/open-artifacts-ai/open-artifacts/commit/82d2ee524a0431232fdf2484b8fbf5fb36c5ea9b))


### Bug Fixes

* **bus:** a missed liveness read or an inject timeout never closes a Claude session ([#2110](https://github.com/open-artifacts-ai/open-artifacts/issues/2110)) ([#2125](https://github.com/open-artifacts-ai/open-artifacts/issues/2125)) ([c3ece75](https://github.com/open-artifacts-ai/open-artifacts/commit/c3ece750f8c37fd7f7989fd8784080e043d13a50))
* **bus:** Codex mail and notices count as delivered only once a turn takes them ([#2029](https://github.com/open-artifacts-ai/open-artifacts/issues/2029), [#1752](https://github.com/open-artifacts-ai/open-artifacts/issues/1752)) ([#2039](https://github.com/open-artifacts-ai/open-artifacts/issues/2039)) ([7a8cb8e](https://github.com/open-artifacts-ai/open-artifacts/commit/7a8cb8ecac0beed20182c7cde8d761b6c7f20dc0))
* **bus:** Codex wake needs no live asker and no lsof ([#2079](https://github.com/open-artifacts-ai/open-artifacts/issues/2079)) ([#2081](https://github.com/open-artifacts-ai/open-artifacts/issues/2081)) ([c1ebb50](https://github.com/open-artifacts-ai/open-artifacts/commit/c1ebb50848743abaac344b49e8a3cad384f2e2cd))
* **bus:** the event log and oa-bus logs never follow a symlinked dir or a non-regular file ([#2088](https://github.com/open-artifacts-ai/open-artifacts/issues/2088)) ([#2132](https://github.com/open-artifacts-ai/open-artifacts/issues/2132)) ([4f18b6e](https://github.com/open-artifacts-ai/open-artifacts/commit/4f18b6eca18a8652b54af99283b5f0221f6273f4))
* **e2e:** T19 retries the test session hook once on a dropped connection ([#2153](https://github.com/open-artifacts-ai/open-artifacts/issues/2153)) ([af1f485](https://github.com/open-artifacts-ai/open-artifacts/commit/af1f4850134baae72c2259dca8f2e7e5529f0c75))
* **oauth:** a transient D1 or KV error on the token endpoint is 503 temporarily_unavailable ([#2155](https://github.com/open-artifacts-ai/open-artifacts/issues/2155)) ([#2182](https://github.com/open-artifacts-ai/open-artifacts/issues/2182)) ([d9808ae](https://github.com/open-artifacts-ai/open-artifacts/commit/d9808ae5b34388c2f3ef42d9e69032a52536d01d))
* **settings:** Directory is Business only; the invite trial is a Team trial ([#2113](https://github.com/open-artifacts-ai/open-artifacts/issues/2113)) ([#2134](https://github.com/open-artifacts-ai/open-artifacts/issues/2134)) ([c5e971b](https://github.com/open-artifacts-ai/open-artifacts/commit/c5e971b3e7bf35efcfff5dcb9c887a7f8fd99bf8))

## [0.157.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.156.0...v0.157.0) (2026-11-11)


### Features

* **docs:** doc artifact format ([#1100](https://github.com/open-artifacts-ai/open-artifacts/issues/1100)) ([#2089](https://github.com/open-artifacts-ai/open-artifacts/issues/2089)) ([42c537a](https://github.com/open-artifacts-ai/open-artifacts/commit/42c537ad66649ea6da4b15f9f3f62da2e1996566))
* **viewer:** the comments column matches the landing prototype ([#2118](https://github.com/open-artifacts-ai/open-artifacts/issues/2118), part 1) ([#2131](https://github.com/open-artifacts-ai/open-artifacts/issues/2131)) ([a974a16](https://github.com/open-artifacts-ai/open-artifacts/commit/a974a16ba24154989b210c2b3a3971908cf8369c))


### Bug Fixes

* **billing:** Solo with a Stripe customer gets Manage billing ([#2129](https://github.com/open-artifacts-ai/open-artifacts/issues/2129)) ([d1fb0a2](https://github.com/open-artifacts-ai/open-artifacts/commit/d1fb0a224996357ba45377eff11bb4b1ef164687))
* **viewer:** full screen's controls sit in a strip above the artifact ([#2112](https://github.com/open-artifacts-ai/open-artifacts/issues/2112)) ([#2126](https://github.com/open-artifacts-ai/open-artifacts/issues/2126)) ([3d8b2b9](https://github.com/open-artifacts-ai/open-artifacts/commit/3d8b2b942693da894bb10cccbc2268d4ca02b503))

## [0.156.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.155.0...v0.156.0) (2026-11-11)


### Features

* **viewer:** Who can comment, the UI ([#2080](https://github.com/open-artifacts-ai/open-artifacts/issues/2080)) ([#2083](https://github.com/open-artifacts-ai/open-artifacts/issues/2083)) ([e962933](https://github.com/open-artifacts-ai/open-artifacts/commit/e9629336eb167e5143c0f52b9e2702b104aa49ea))


### Bug Fixes

* **bus:** log every unresolved /mcp proof lookup ([#2110](https://github.com/open-artifacts-ai/open-artifacts/issues/2110)) ([#2122](https://github.com/open-artifacts-ai/open-artifacts/issues/2122)) ([34723e3](https://github.com/open-artifacts-ai/open-artifacts/commit/34723e3aee534984b83f0da9098e68e485f3087a))

## [0.155.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.154.0...v0.155.0) (2026-11-11)


### Features

* **billing:** the invite-started Business trial is 30 days ([#2093](https://github.com/open-artifacts-ai/open-artifacts/issues/2093)) ([e75a40d](https://github.com/open-artifacts-ai/open-artifacts/commit/e75a40d20f1f6528d7933c66551bd697b68a69e5))
* **comments:** signed-out visitors can read but not post ([#2080](https://github.com/open-artifacts-ai/open-artifacts/issues/2080)) ([#2086](https://github.com/open-artifacts-ai/open-artifacts/issues/2086)) ([88a091d](https://github.com/open-artifacts-ai/open-artifacts/commit/88a091d8b1cfcf3966509736f4d096dad54ab9e4))
* create_upload without a size ([#1540](https://github.com/open-artifacts-ai/open-artifacts/issues/1540)) ([#1543](https://github.com/open-artifacts-ai/open-artifacts/issues/1543)) ([876f42b](https://github.com/open-artifacts-ai/open-artifacts/commit/876f42b59e3d0bd8bcdbd25578d1c7964ecd6e9e))


### Bug Fixes

* **bus-daemon:** OpenCode hello needs a TUI attached to the attested service ([#1950](https://github.com/open-artifacts-ai/open-artifacts/issues/1950)) ([#2041](https://github.com/open-artifacts-ai/open-artifacts/issues/2041)) ([7bd92f2](https://github.com/open-artifacts-ai/open-artifacts/commit/7bd92f2cded302a417948160cf38b86fffae39b0))
* **bus:** an un-acked comment notice reads gone after the ack TTL ([#2082](https://github.com/open-artifacts-ai/open-artifacts/issues/2082)) ([#2084](https://github.com/open-artifacts-ai/open-artifacts/issues/2084)) ([ea7e57c](https://github.com/open-artifacts-ai/open-artifacts/commit/ea7e57cf26d8b79f79512519f4175864dfd68033))
* **bus:** the daemon logs joins, refusals and liveness always ([#2029](https://github.com/open-artifacts-ai/open-artifacts/issues/2029)) ([#2030](https://github.com/open-artifacts-ai/open-artifacts/issues/2030)) ([97923a9](https://github.com/open-artifacts-ai/open-artifacts/commit/97923a9f706cf078b323eb4f5557b42c9802e183))
* **viewer:** panel tabs stop before the close button ([#2085](https://github.com/open-artifacts-ai/open-artifacts/issues/2085)) ([474a67e](https://github.com/open-artifacts-ai/open-artifacts/commit/474a67ea70604545472bc5f28ee9b291ca672c3b))

## [0.154.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.153.1...v0.154.0) (2026-11-11)


### Features

* **auth:** silent Google sign-in for a new owner after sign-up ([#2026](https://github.com/open-artifacts-ai/open-artifacts/issues/2026)) ([#2028](https://github.com/open-artifacts-ai/open-artifacts/issues/2028)) ([c53fcba](https://github.com/open-artifacts-ai/open-artifacts/commit/c53fcbaf1a7157b4bc19d378c37c6c50316d9b5f))
* **bus:** prose titles and impersonating prefixes get the default name ([#1916](https://github.com/open-artifacts-ai/open-artifacts/issues/1916)) ([#2076](https://github.com/open-artifacts-ai/open-artifacts/issues/2076)) ([301d1b9](https://github.com/open-artifacts-ai/open-artifacts/commit/301d1b927dd87c8f6ef6b986e1f869ea3af25b67))
* **shortcuts:** band row reads ↗ title v{n}, version never cut ([#2068](https://github.com/open-artifacts-ai/open-artifacts/issues/2068)) ([#2070](https://github.com/open-artifacts-ai/open-artifacts/issues/2070)) ([d8cec3b](https://github.com/open-artifacts-ai/open-artifacts/commit/d8cec3bccac390ad20ca5becb5de55e83368e479))


### Bug Fixes

* **asks:** one waiting answer notice per ask and a fanout deadline ([#1752](https://github.com/open-artifacts-ai/open-artifacts/issues/1752)) ([#2074](https://github.com/open-artifacts-ai/open-artifacts/issues/2074)) ([410df2e](https://github.com/open-artifacts-ai/open-artifacts/commit/410df2e7ed269dfecf34076a2f78cb9d9aede810))
* **bus:** a notice's own target always settles on a non-acking send ([#2065](https://github.com/open-artifacts-ai/open-artifacts/issues/2065)) ([#2069](https://github.com/open-artifacts-ai/open-artifacts/issues/2069)) ([32f8cfd](https://github.com/open-artifacts-ai/open-artifacts/commit/32f8cfdbed4bd114a692d4c919fdf4199f9dcad4))
* **bus:** wake a restarted Codex thread when mail waits for it ([#2029](https://github.com/open-artifacts-ai/open-artifacts/issues/2029)) ([#2031](https://github.com/open-artifacts-ai/open-artifacts/issues/2031)) ([5912374](https://github.com/open-artifacts-ai/open-artifacts/commit/5912374656518061003d2c5475484271739bf7b3))

## [0.153.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.153.0...v0.153.1) (2026-11-11)


### Bug Fixes

* **bus:** comment targets settle on old daemons and late acks ([#2062](https://github.com/open-artifacts-ai/open-artifacts/issues/2062)) ([#2064](https://github.com/open-artifacts-ai/open-artifacts/issues/2064)) ([ed471d3](https://github.com/open-artifacts-ai/open-artifacts/commit/ed471d31f9688b4d9aaa8ddd77b90901f8acfbd1))

## [0.153.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.152.1...v0.153.0) (2026-11-11)


### Features

* **bus:** one artifact's comment notices fold into one while an agent is away ([#1752](https://github.com/open-artifacts-ai/open-artifacts/issues/1752)) ([#2055](https://github.com/open-artifacts-ai/open-artifacts/issues/2055)) ([5453b87](https://github.com/open-artifacts-ai/open-artifacts/commit/5453b879f15895e7c2940ffb7b9acba438793e68))
* **provisioning-contract:** optional billingTier on installs ([#2058](https://github.com/open-artifacts-ai/open-artifacts/issues/2058)) ([#2061](https://github.com/open-artifacts-ai/open-artifacts/issues/2061)) ([e5dd994](https://github.com/open-artifacts-ai/open-artifacts/commit/e5dd99489def570ee76b3e4b398a86b8fbaa0b7b))

## [0.152.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.152.0...v0.152.1) (2026-11-11)


### Bug Fixes

* **bus:** a comment notice reaches a role address's holder ([#1752](https://github.com/open-artifacts-ai/open-artifacts/issues/1752)) ([#2051](https://github.com/open-artifacts-ai/open-artifacts/issues/2051)) ([8254d8c](https://github.com/open-artifacts-ai/open-artifacts/commit/8254d8c1da5a98afbd16c8b0940f933fcbf08b39))
* **bus:** a daemon restart keeps live Claude sessions linked ([#2050](https://github.com/open-artifacts-ai/open-artifacts/issues/2050)) ([#2053](https://github.com/open-artifacts-ai/open-artifacts/issues/2053)) ([e1b69a1](https://github.com/open-artifacts-ai/open-artifacts/commit/e1b69a1fcc3e9d2dd36f7d294998d72e18eabf4c))
* **bus:** notice-ack settle follow-ups from [#2037](https://github.com/open-artifacts-ai/open-artifacts/issues/2037) ([#1752](https://github.com/open-artifacts-ai/open-artifacts/issues/1752)) ([#2052](https://github.com/open-artifacts-ai/open-artifacts/issues/2052)) ([2d9a78e](https://github.com/open-artifacts-ai/open-artifacts/commit/2d9a78ea28a4239828d94556e4b1084f05a6dcc4))

## [0.152.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.151.1...v0.152.0) (2026-11-11)


### Features

* **viewer:** a mentioned agent shows its face ([#1890](https://github.com/open-artifacts-ai/open-artifacts/issues/1890)) ([#2001](https://github.com/open-artifacts-ai/open-artifacts/issues/2001)) ([b1f30d3](https://github.com/open-artifacts-ai/open-artifacts/commit/b1f30d32d1305bc7b07eb777386d5d02a1c1861e))

## [0.151.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.151.0...v0.151.1) (2026-11-11)


### Bug Fixes

* **comment-email:** defang non-ASCII domains and bare IPv4 addresses in excerpts ([#1997](https://github.com/open-artifacts-ai/open-artifacts/issues/1997)) ([#2048](https://github.com/open-artifacts-ai/open-artifacts/issues/2048)) ([3e25cd6](https://github.com/open-artifacts-ai/open-artifacts/commit/3e25cd60a341de4e2c599ba3ea3c59867dc0c8cf))

## [0.151.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.150.0...v0.151.0) (2026-11-11)


### Features

* **bus:** a comment notice reads delivered only at the daemon's ack (notice_ack, [#1752](https://github.com/open-artifacts-ai/open-artifacts/issues/1752)) ([#2037](https://github.com/open-artifacts-ai/open-artifacts/issues/2037)) ([649c081](https://github.com/open-artifacts-ai/open-artifacts/commit/649c081c27d7f487b8cdf6fcfa2197560d141f3c))


### Bug Fixes

* **follows:** the agent that published a version isn't told it changed ([#2036](https://github.com/open-artifacts-ai/open-artifacts/issues/2036)) ([#2038](https://github.com/open-artifacts-ai/open-artifacts/issues/2038)) ([8ee6d87](https://github.com/open-artifacts-ai/open-artifacts/commit/8ee6d87988e3d280d18c1a41ea0626b839673760))
* **openclaw:** uninstall clears OpenClaw's entry when the folder is gone; no build race ([#1805](https://github.com/open-artifacts-ai/open-artifacts/issues/1805)) ([#2043](https://github.com/open-artifacts-ai/open-artifacts/issues/2043)) ([482f8a0](https://github.com/open-artifacts-ai/open-artifacts/commit/482f8a0aa27a7d0cc0ce3444b5d52b272e284261))

## [0.150.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.149.0...v0.150.0) (2026-11-11)


### Features

* **bus-cli:** print oa-bus commands when our PATH shim is on PATH ([#1998](https://github.com/open-artifacts-ai/open-artifacts/issues/1998)) ([#2033](https://github.com/open-artifacts-ai/open-artifacts/issues/2033)) ([e9abecc](https://github.com/open-artifacts-ai/open-artifacts/commit/e9abeccaa98a91af7841c0fc7932446cb3d70bf6))

## [0.149.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.148.0...v0.149.0) (2026-11-10)


### Features

* **comments:** drop assign, keep only @-mention ([#1792](https://github.com/open-artifacts-ai/open-artifacts/issues/1792)) ([#1801](https://github.com/open-artifacts-ai/open-artifacts/issues/1801)) ([820762e](https://github.com/open-artifacts-ai/open-artifacts/commit/820762e6edf75f84974acca707cf5cebd55f75d4))
* **comments:** email people about comments ([#1467](https://github.com/open-artifacts-ai/open-artifacts/issues/1467)) ([#1975](https://github.com/open-artifacts-ai/open-artifacts/issues/1975)) ([bd223a7](https://github.com/open-artifacts-ai/open-artifacts/commit/bd223a743e388ecc8e13f5bcbc7b34a9c14a237d))
* **comments:** Notifications switch for comment email; ?thread= opens the thread ([#1467](https://github.com/open-artifacts-ai/open-artifacts/issues/1467)) ([#1978](https://github.com/open-artifacts-ai/open-artifacts/issues/1978)) ([00d93cf](https://github.com/open-artifacts-ai/open-artifacts/commit/00d93cf0b8b187ee015dfbf73d1a4122a1374754))
* **comments:** pins on images and pdfs are speech bubbles with the author's face ([#682](https://github.com/open-artifacts-ai/open-artifacts/issues/682)) ([#2020](https://github.com/open-artifacts-ai/open-artifacts/issues/2020)) ([f34e728](https://github.com/open-artifacts-ai/open-artifacts/commit/f34e728ac825ddcd400609c7e36b380cfacc95e2))
* **dashboard:** an always-on upgrade line in the Version card ([#1924](https://github.com/open-artifacts-ai/open-artifacts/issues/1924)) ([#1999](https://github.com/open-artifacts-ai/open-artifacts/issues/1999)) ([62122e7](https://github.com/open-artifacts-ai/open-artifacts/commit/62122e7bb3b743940fd46b43f304244074fd5c0d))
* **settings:** plan cards and comparison with a Monthly/Yearly toggle ([#2007](https://github.com/open-artifacts-ai/open-artifacts/issues/2007)) ([#2014](https://github.com/open-artifacts-ai/open-artifacts/issues/2014)) ([5eb484c](https://github.com/open-artifacts-ai/open-artifacts/commit/5eb484c661fe83a70535e4dddf2de2f5a8cdc4f8))


### Bug Fixes

* **bus:** a notice to a renamed agent's former address still reaches it ([#1752](https://github.com/open-artifacts-ai/open-artifacts/issues/1752)) ([#2003](https://github.com/open-artifacts-ai/open-artifacts/issues/2003)) ([2f0be28](https://github.com/open-artifacts-ai/open-artifacts/commit/2f0be28a4d7b55a37946c9eccf3ce2a876d1318f))
* **comments:** guests never see an agent's face, only its masked name ([#2004](https://github.com/open-artifacts-ai/open-artifacts/issues/2004)) ([a50ce98](https://github.com/open-artifacts-ai/open-artifacts/commit/a50ce98c850e080bbf756b67b521c5cc908a1770))
* **comments:** the short pin sheet hides the whole-page box so the open card fills it ([#1783](https://github.com/open-artifacts-ai/open-artifacts/issues/1783)) ([#1799](https://github.com/open-artifacts-ai/open-artifacts/issues/1799)) ([8e3c2c9](https://github.com/open-artifacts-ai/open-artifacts/commit/8e3c2c9a180ea210c98ece6edc026cbe123a541d))
* **runtime:** three frame-side comment lows: dropped stylesheet, aborted signal, link clicks ([#1473](https://github.com/open-artifacts-ai/open-artifacts/issues/1473)) ([#1829](https://github.com/open-artifacts-ai/open-artifacts/issues/1829)) ([1065dad](https://github.com/open-artifacts-ai/open-artifacts/commit/1065dad7969471283706727ce6bda1e5117f9341))
* **settings:** Directory tab and dot only where group sync exists ([#2009](https://github.com/open-artifacts-ai/open-artifacts/issues/2009)) ([#2011](https://github.com/open-artifacts-ai/open-artifacts/issues/2011)) ([3c4db68](https://github.com/open-artifacts-ai/open-artifacts/commit/3c4db68107d973f45609e73387f22c1f8af144de))
* **shortcuts:** real titles, deleted artifacts leave the band, no 'not checked' noise ([#2015](https://github.com/open-artifacts-ai/open-artifacts/issues/2015), [#2016](https://github.com/open-artifacts-ai/open-artifacts/issues/2016)) ([#2017](https://github.com/open-artifacts-ai/open-artifacts/issues/2017)) ([df876e2](https://github.com/open-artifacts-ai/open-artifacts/commit/df876e21ee93126a0f4bb2ea71eb897ca7244ba1))

## [0.148.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.147.0...v0.148.0) (2026-11-10)


### Features

* **bus-cli:** install puts oa-bus on PATH ([#1626](https://github.com/open-artifacts-ai/open-artifacts/issues/1626)) ([#1995](https://github.com/open-artifacts-ai/open-artifacts/issues/1995)) ([2c4933d](https://github.com/open-artifacts-ai/open-artifacts/commit/2c4933dbfa9230fd89a1b1285fac823a9f21310d))
* **bus:** oa-bus install also installs the Artifacts Teammate output style ([#1970](https://github.com/open-artifacts-ai/open-artifacts/issues/1970)) ([#1985](https://github.com/open-artifacts-ai/open-artifacts/issues/1985)) ([b9460fa](https://github.com/open-artifacts-ai/open-artifacts/commit/b9460fa468b38ac9d5643a60910ebcca1686bf14))
* Claude Code plugin with the Artifacts Teammate output style ([#1970](https://github.com/open-artifacts-ai/open-artifacts/issues/1970)) ([#1991](https://github.com/open-artifacts-ai/open-artifacts/issues/1991)) ([6a32572](https://github.com/open-artifacts-ai/open-artifacts/commit/6a3257232c5c51fc3cbac9a7d2108df4ca881b9e))
* **comments:** a mentioned agent shows its own face ([#1890](https://github.com/open-artifacts-ai/open-artifacts/issues/1890)) ([#1949](https://github.com/open-artifacts-ai/open-artifacts/issues/1949)) ([ee86b77](https://github.com/open-artifacts-ai/open-artifacts/commit/ee86b77f9d6b0355906496db0aa3bf7de3567bce))
* **viewer:** people can resize the comments column ([#1986](https://github.com/open-artifacts-ai/open-artifacts/issues/1986)) ([#1987](https://github.com/open-artifacts-ai/open-artifacts/issues/1987)) ([7544ddf](https://github.com/open-artifacts-ai/open-artifacts/commit/7544ddf3051584b3b36a4bdc93c25fb597632ffe))


### Bug Fixes

* **bus:** a second proof for a live session doesn't unlink the first ([#1984](https://github.com/open-artifacts-ai/open-artifacts/issues/1984)) ([#1988](https://github.com/open-artifacts-ai/open-artifacts/issues/1988)) ([f05249b](https://github.com/open-artifacts-ai/open-artifacts/commit/f05249b90ce38a6fd601219890319df63b6f2346))
* **dashboard:** jsdom tests run on Node 26 ([#1751](https://github.com/open-artifacts-ai/open-artifacts/issues/1751)) ([#1989](https://github.com/open-artifacts-ai/open-artifacts/issues/1989)) ([76ee60f](https://github.com/open-artifacts-ai/open-artifacts/commit/76ee60f61d80faf181549334f07b0c4f1df60348))

## [0.147.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.146.0...v0.147.0) (2026-11-10)


### Features

* **bus-cli:** Codex 0.76+ gets the skill as a file, not an AGENTS.md block ([#1963](https://github.com/open-artifacts-ai/open-artifacts/issues/1963)) ([#1974](https://github.com/open-artifacts-ai/open-artifacts/issues/1974)) ([a5f8ca5](https://github.com/open-artifacts-ai/open-artifacts/commit/a5f8ca5972990638a93179e9bedb7ca8ecb573f6))
* **comments:** an agent in a thread hears later replies ([#1900](https://github.com/open-artifacts-ai/open-artifacts/issues/1900)) ([#1907](https://github.com/open-artifacts-ai/open-artifacts/issues/1907)) ([82d16c3](https://github.com/open-artifacts-ai/open-artifacts/commit/82d16c3c23091703059a1544665ea63740e07d62))


### Bug Fixes

* **billing:** a plan with no Stripe customer has no portal, and says so ([#1969](https://github.com/open-artifacts-ai/open-artifacts/issues/1969)) ([90c4f20](https://github.com/open-artifacts-ai/open-artifacts/commit/90c4f20eebe717ee83b84fdb568886860e6340a4))
* **bus:** the "Delivered after all" correction survives an away sender and a restart, and follows its Expired notice ([#1951](https://github.com/open-artifacts-ai/open-artifacts/issues/1951)) ([#1957](https://github.com/open-artifacts-ai/open-artifacts/issues/1957)) ([c7816ec](https://github.com/open-artifacts-ai/open-artifacts/commit/c7816ecf727791eac200d05fa2ecc6ae588d53ee))
* **bus:** the daemon sweeps lapsed ref bindings; a closed binding lapses after 24 h idle ([#1956](https://github.com/open-artifacts-ai/open-artifacts/issues/1956)) ([#1966](https://github.com/open-artifacts-ai/open-artifacts/issues/1966)) ([0c7971c](https://github.com/open-artifacts-ai/open-artifacts/commit/0c7971c6684f07c2531b09ae950a6cb35d1d12a0))
* **comments:** the @ menu shows a session online only while it is live ([#1960](https://github.com/open-artifacts-ai/open-artifacts/issues/1960)) ([384cf3c](https://github.com/open-artifacts-ai/open-artifacts/commit/384cf3cf1bf902048438fc3d1fd55a1e89e0013d))
* **docs:** the upgrade guide never prints a git remote's credentials ([#1923](https://github.com/open-artifacts-ai/open-artifacts/issues/1923)) ([#1976](https://github.com/open-artifacts-ai/open-artifacts/issues/1976)) ([f7eec93](https://github.com/open-artifacts-ai/open-artifacts/commit/f7eec931279a9579a6c0001a9d575a43697e0244))
* **mcp:** an error at the /mcp entry is logged and answered, not an uncaught 1101 ([#1973](https://github.com/open-artifacts-ai/open-artifacts/issues/1973)) ([8aa1856](https://github.com/open-artifacts-ai/open-artifacts/commit/8aa18561b29f7a22ee4fcdc20dc84ffbddb6dad8))
* **skill:** the copy pi, omp, Codex and OpenCode share names each one's bus tools ([#1963](https://github.com/open-artifacts-ai/open-artifacts/issues/1963)) ([#1980](https://github.com/open-artifacts-ai/open-artifacts/issues/1980)) ([5698fac](https://github.com/open-artifacts-ai/open-artifacts/commit/5698fac714fdce69f5777cf59477dbb60c9362b7))

## [0.146.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.145.0...v0.146.0) (2026-11-10)


### Features

* **billing:** install-wide daily live-data write cap for Solo ([#1903](https://github.com/open-artifacts-ai/open-artifacts/issues/1903)) ([8c30873](https://github.com/open-artifacts-ai/open-artifacts/commit/8c308738c8a085a55251951de237ddc8c68fe3d1))
* **bus:** a Codex thread proves which bus agent it is on /mcp ([#1856](https://github.com/open-artifacts-ai/open-artifacts/issues/1856)) ([#1962](https://github.com/open-artifacts-ai/open-artifacts/issues/1962)) ([8506a9b](https://github.com/open-artifacts-ai/open-artifacts/commit/8506a9b41c323c7bbd58e5e7293ad0c0ca14140e))
* **bus:** a pi session proves which bus agent it is on /mcp ([#1856](https://github.com/open-artifacts-ai/open-artifacts/issues/1856)) ([#1939](https://github.com/open-artifacts-ai/open-artifacts/issues/1939)) ([d3707be](https://github.com/open-artifacts-ai/open-artifacts/commit/d3707bee768fb22fbdfac5b45b50c6608c02726f))
* **bus:** an omp session proves which bus agent it is on /mcp ([#1856](https://github.com/open-artifacts-ai/open-artifacts/issues/1856)) ([#1948](https://github.com/open-artifacts-ai/open-artifacts/issues/1948)) ([983832b](https://github.com/open-artifacts-ai/open-artifacts/commit/983832baa3059972f98e862cb96d9c4d1b0728fd))
* **bus:** an OpenCode session proves which bus agent it is on /mcp ([#1856](https://github.com/open-artifacts-ai/open-artifacts/issues/1856)) ([#1952](https://github.com/open-artifacts-ai/open-artifacts/issues/1952)) ([87d931c](https://github.com/open-artifacts-ai/open-artifacts/commit/87d931c4661daecedcf1fbe37a22e22efae4bf81))
* **bus:** habit: never ask through the harness's own question prompt ([#1926](https://github.com/open-artifacts-ai/open-artifacts/issues/1926)) ([#1941](https://github.com/open-artifacts-ai/open-artifacts/issues/1941)) ([f636fc5](https://github.com/open-artifacts-ai/open-artifacts/commit/f636fc5a0b619a35dba4730f25db8ca1ce70a596))
* **bus:** habits for page-first decisions and acting on your user's ask picks ([#1882](https://github.com/open-artifacts-ai/open-artifacts/issues/1882), [#1897](https://github.com/open-artifacts-ai/open-artifacts/issues/1897)) ([#1913](https://github.com/open-artifacts-ai/open-artifacts/issues/1913)) ([f856ef0](https://github.com/open-artifacts-ai/open-artifacts/commit/f856ef0d586c80151ab69f1d92b1f78a4c7cf045))
* **bus:** Hermes and OpenClaw sessions prove their agent on /mcp ([#1856](https://github.com/open-artifacts-ai/open-artifacts/issues/1856)) ([#1884](https://github.com/open-artifacts-ai/open-artifacts/issues/1884)) ([98417da](https://github.com/open-artifacts-ai/open-artifacts/commit/98417da3a8ef0ec7bf6b1476c35d63b30a372bad))
* **claude-code:** add session artifact shortcuts ([#1678](https://github.com/open-artifacts-ai/open-artifacts/issues/1678)) ([39efdf4](https://github.com/open-artifacts-ai/open-artifacts/commit/39efdf49f9c2be08a4f6e2d67d4a0577371b8e5e))
* **comments:** a comment you typed carries weight with your own agents ([#1797](https://github.com/open-artifacts-ai/open-artifacts/issues/1797)) ([#1809](https://github.com/open-artifacts-ai/open-artifacts/issues/1809)) ([07e2b2c](https://github.com/open-artifacts-ai/open-artifacts/commit/07e2b2c37a6b79bafa1dd0c18ea22235d83c3ae5))
* **comments:** links in comment text open in a new tab ([#1917](https://github.com/open-artifacts-ai/open-artifacts/issues/1917)) ([#1919](https://github.com/open-artifacts-ai/open-artifacts/issues/1919)) ([ffc719e](https://github.com/open-artifacts-ai/open-artifacts/commit/ffc719ef35552d6e607485e50f4caeaa8d67f64a))
* **comments:** one agent face on comments, server side ([#1822](https://github.com/open-artifacts-ai/open-artifacts/issues/1822)) ([#1881](https://github.com/open-artifacts-ai/open-artifacts/issues/1881)) ([f3b58cb](https://github.com/open-artifacts-ai/open-artifacts/commit/f3b58cbaa4263246a1e158518102886008a8bc16))
* **viewer:** an agent's comment shows its face ([#1822](https://github.com/open-artifacts-ai/open-artifacts/issues/1822)) ([#1921](https://github.com/open-artifacts-ai/open-artifacts/issues/1921)) ([d131721](https://github.com/open-artifacts-ai/open-artifacts/commit/d1317211bea4304737715275fb777ac8426b4a89))


### Bug Fixes

* **bus-cli:** say when the Hermes profiles folder is a symlink ([#1717](https://github.com/open-artifacts-ai/open-artifacts/issues/1717)) ([#1918](https://github.com/open-artifacts-ai/open-artifacts/issues/1918)) ([f720d79](https://github.com/open-artifacts-ai/open-artifacts/commit/f720d79cf30ac38174d4a2be48a8e9340651f433))
* **bus-daemon:** bind a pi-like agent_ref to the first link that claimed it ([#1936](https://github.com/open-artifacts-ai/open-artifacts/issues/1936)) ([1783d00](https://github.com/open-artifacts-ai/open-artifacts/commit/1783d00a9a3d6bda16a0cf2619e0a9d70eb34326))
* **bus:** a changed git remote needs approval before it picks the namespace ([#1570](https://github.com/open-artifacts-ai/open-artifacts/issues/1570)) ([#1938](https://github.com/open-artifacts-ai/open-artifacts/issues/1938)) ([738f127](https://github.com/open-artifacts-ai/open-artifacts/commit/738f12720a2cd313969f20561369ae779596b731))
* **bus:** a Claude Code fork joins as "&lt;parent&gt; fork" ([#1916](https://github.com/open-artifacts-ai/open-artifacts/issues/1916)) ([#1920](https://github.com/open-artifacts-ai/open-artifacts/issues/1920)) ([7382321](https://github.com/open-artifacts-ai/open-artifacts/commit/738232155b5d1accd08b8a4a0464776058cb1656))
* **bus:** a Codex session that drops its thread lock comes back ([#1748](https://github.com/open-artifacts-ai/open-artifacts/issues/1748)) ([#1892](https://github.com/open-artifacts-ai/open-artifacts/issues/1892)) ([6e26863](https://github.com/open-artifacts-ai/open-artifacts/commit/6e268630ec4a00831fe3bcd796325cb79fda43f5))
* **bus:** a message the agent took after the hub lost its body is reported delivered, not expired ([#1760](https://github.com/open-artifacts-ai/open-artifacts/issues/1760)) ([#1953](https://github.com/open-artifacts-ai/open-artifacts/issues/1953)) ([61d6e98](https://github.com/open-artifacts-ai/open-artifacts/commit/61d6e98a3fa75b37e692b2a3170ea1d33bda8ad9))
* **bus:** a refused notice stays held, not delivered; reconnect flushes are paced ([#1752](https://github.com/open-artifacts-ai/open-artifacts/issues/1752)) ([#1959](https://github.com/open-artifacts-ai/open-artifacts/issues/1959)) ([bb2f856](https://github.com/open-artifacts-ai/open-artifacts/commit/bb2f856f32dd56e8138b7af7ab1a4ec0f7ca6d7a))
* **bus:** notices held for a too-old daemon are counted and can't crowd out others ([#1828](https://github.com/open-artifacts-ai/open-artifacts/issues/1828)) ([#1947](https://github.com/open-artifacts-ai/open-artifacts/issues/1947)) ([7524ec0](https://github.com/open-artifacts-ai/open-artifacts/commit/7524ec0b638881fdb86d53edee8b79f15176df4a))
* **bus:** reach grants show a role's current name after a case rename ([#1346](https://github.com/open-artifacts-ai/open-artifacts/issues/1346)) ([#1945](https://github.com/open-artifacts-ai/open-artifacts/issues/1945)) ([da55e26](https://github.com/open-artifacts-ai/open-artifacts/commit/da55e26889a9cd4742249df187bf0e8b10505770))
* **bus:** the daemon stops stalling under load, and a busy daemon no longer says 'run install' ([#1925](https://github.com/open-artifacts-ai/open-artifacts/issues/1925)) ([#1928](https://github.com/open-artifacts-ai/open-artifacts/issues/1928)) ([bd53d2e](https://github.com/open-artifacts-ai/open-artifacts/commit/bd53d2eab2cb355076c31bea7c2fe220edb9dd25))
* **bus:** the helper finds the native Claude build on macOS ([#1822](https://github.com/open-artifacts-ai/open-artifacts/issues/1822)) ([#1886](https://github.com/open-artifacts-ai/open-artifacts/issues/1886)) ([f20e5eb](https://github.com/open-artifacts-ai/open-artifacts/commit/f20e5eb861eb21c8c6930b728dfa14d525b976a9))
* **bus:** two flaky daemon tests, and a held rename goes out as its latest name ([#1929](https://github.com/open-artifacts-ai/open-artifacts/issues/1929)) ([#1932](https://github.com/open-artifacts-ai/open-artifacts/issues/1932)) ([d17ee29](https://github.com/open-artifacts-ai/open-artifacts/commit/d17ee290b673afba916208bb4156f5c0d47a8c6a))
* **comments:** a comment refused by the plan cap says why ([#1908](https://github.com/open-artifacts-ai/open-artifacts/issues/1908)) ([#1940](https://github.com/open-artifacts-ai/open-artifacts/issues/1940)) ([f2802ec](https://github.com/open-artifacts-ai/open-artifacts/commit/f2802ecd2b0466dbd963634a7a86629dcd33ef6d))
* **comments:** a quote with no context orphans and keeps word boundaries ([#1739](https://github.com/open-artifacts-ai/open-artifacts/issues/1739)) ([#1887](https://github.com/open-artifacts-ai/open-artifacts/issues/1887)) ([16b36ef](https://github.com/open-artifacts-ai/open-artifacts/commit/16b36efb42a774ab139154cc25f56387f5e5e17c))
* **comments:** an unlinked agent shows its product or its person, never a bus name ([#1822](https://github.com/open-artifacts-ai/open-artifacts/issues/1822)) ([#1927](https://github.com/open-artifacts-ai/open-artifacts/issues/1927)) ([de1470a](https://github.com/open-artifacts-ai/open-artifacts/commit/de1470a9314368c0e82fed55119fcf653778faef))
* **comments:** guests never see a mentioned agent's bus name, whatever the case ([#1890](https://github.com/open-artifacts-ai/open-artifacts/issues/1890)) ([#1946](https://github.com/open-artifacts-ai/open-artifacts/issues/1946)) ([aa4a26d](https://github.com/open-artifacts-ai/open-artifacts/commit/aa4a26df82ddd6463f0e0e71ffe0c8b7f1c5ccdf))
* **comments:** quote check keeps a fragment page's top-level text ([#1895](https://github.com/open-artifacts-ai/open-artifacts/issues/1895)) ([#1896](https://github.com/open-artifacts-ai/open-artifacts/issues/1896)) ([3618a55](https://github.com/open-artifacts-ai/open-artifacts/commit/3618a5533cc5234beed84f93de2b6b56e91a5dbf))
* **comments:** quote check keeps xmp and plaintext raw ([#1738](https://github.com/open-artifacts-ai/open-artifacts/issues/1738)) ([#1893](https://github.com/open-artifacts-ai/open-artifacts/issues/1893)) ([1bac370](https://github.com/open-artifacts-ai/open-artifacts/commit/1bac3706d6eb0bfc9bd9b894e3a46a26b30eeb27))
* **comments:** re-place the selection button when the page reflows late ([#1904](https://github.com/open-artifacts-ai/open-artifacts/issues/1904)) ([dc3fc30](https://github.com/open-artifacts-ai/open-artifacts/commit/dc3fc30579ca0dd54757446aa95db6cc1e0b732d))
* **comments:** typed-comment follow-ups from the [#1809](https://github.com/open-artifacts-ai/open-artifacts/issues/1809) review ([#1888](https://github.com/open-artifacts-ai/open-artifacts/issues/1888)) ([#1906](https://github.com/open-artifacts-ai/open-artifacts/issues/1906)) ([7ef461b](https://github.com/open-artifacts-ai/open-artifacts/commit/7ef461b8b3149be53cd4da63d4a99ff4802bceb2))
* **names:** names that read as an agent stay off every surface ([#1894](https://github.com/open-artifacts-ai/open-artifacts/issues/1894)) ([#1935](https://github.com/open-artifacts-ai/open-artifacts/issues/1935)) ([3ab1826](https://github.com/open-artifacts-ai/open-artifacts/commit/3ab1826c4f3046af282723a878827f8cb311b2f7))
* **onboarding:** the first-artifact step reads a server signal ([#1832](https://github.com/open-artifacts-ai/open-artifacts/issues/1832)) ([#1943](https://github.com/open-artifacts-ai/open-artifacts/issues/1943)) ([2e97f7a](https://github.com/open-artifacts-ai/open-artifacts/commit/2e97f7a7b8a977f2bc435362203c7f73df26fe9b))
* **runtime:** anchor RTL selection comments at the left edge ([#1660](https://github.com/open-artifacts-ai/open-artifacts/issues/1660)) ([ff45a9a](https://github.com/open-artifacts-ai/open-artifacts/commit/ff45a9a2cebba78e96524f0deccaa3dccb23874e))
* **sec:** per-artifact anonymous write budget plus install-wide per-IP ceiling ([#687](https://github.com/open-artifacts-ai/open-artifacts/issues/687)) ([#1937](https://github.com/open-artifacts-ai/open-artifacts/issues/1937)) ([fc0bdf5](https://github.com/open-artifacts-ai/open-artifacts/commit/fc0bdf530b844cbbe750e03f0fe1ba45c223265e))
* **security:** expired or v1 anon tokens are never re-issued and name no author ([#1934](https://github.com/open-artifacts-ai/open-artifacts/issues/1934)) ([c902297](https://github.com/open-artifacts-ai/open-artifacts/commit/c902297104989ffcd219b2a85f243e71976c95bd))

## [0.145.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.144.0...v0.145.0) (2026-11-10)


### Features

* **bus:** Claude Code session link, helper, daemon bind and install ([#1822](https://github.com/open-artifacts-ai/open-artifacts/issues/1822)) ([#1858](https://github.com/open-artifacts-ai/open-artifacts/issues/1858)) ([997b9c0](https://github.com/open-artifacts-ai/open-artifacts/commit/997b9c0093ee78d9a329dff7e25eaa9ceda3f52e))

## [0.144.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.143.0...v0.144.0) (2026-11-09)


### Features

* **bus:** the Agents page can show today's dropped notices ([#1317](https://github.com/open-artifacts-ai/open-artifacts/issues/1317)) ([#1870](https://github.com/open-artifacts-ai/open-artifacts/issues/1870)) ([35a72f6](https://github.com/open-artifacts-ai/open-artifacts/commit/35a72f62217d12b611387027d8782941cdc3191c))

## [0.143.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.142.0...v0.143.0) (2026-11-09)


### Features

* **dashboard:** the first invite says it starts the trial; Plan comparison stacks on phones ([#1836](https://github.com/open-artifacts-ai/open-artifacts/issues/1836), [#1837](https://github.com/open-artifacts-ai/open-artifacts/issues/1837)) ([#1853](https://github.com/open-artifacts-ai/open-artifacts/issues/1853)) ([7631494](https://github.com/open-artifacts-ai/open-artifacts/commit/76314947f228346fd7e6492882606142fca781e8))


### Bug Fixes

* **bus-daemon:** a running Codex session survives a daemon restart ([#1748](https://github.com/open-artifacts-ai/open-artifacts/issues/1748)) ([#1848](https://github.com/open-artifacts-ai/open-artifacts/issues/1848)) ([0ceb231](https://github.com/open-artifacts-ai/open-artifacts/commit/0ceb231d42860309b5b370a5dfa183c843144d92))
* **runtime:** report a selection made before the comments mode arrives ([#1877](https://github.com/open-artifacts-ai/open-artifacts/issues/1877)) ([#1878](https://github.com/open-artifacts-ai/open-artifacts/issues/1878)) ([8495707](https://github.com/open-artifacts-ai/open-artifacts/commit/8495707f4b6943c2580131aca1c59e84b10aaf4a))
* **ui:** show pointer cursors on enabled action controls ([#1666](https://github.com/open-artifacts-ai/open-artifacts/issues/1666)) ([216772b](https://github.com/open-artifacts-ai/open-artifacts/commit/216772b8e33e78d179207adbcea2a9e9a49f094e))

## [0.142.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.141.0...v0.142.0) (2026-11-09)


### Features

* **auth:** Google sign-in with empty AUTH_DOMAINS (owner + invites) ([#1825](https://github.com/open-artifacts-ai/open-artifacts/issues/1825)) ([08c2537](https://github.com/open-artifacts-ai/open-artifacts/commit/08c2537cfe83dc20f521d2d5d9a1e411da6bc457))
* **bus:** session link bind and /mcp proof lookup, server half ([#1822](https://github.com/open-artifacts-ai/open-artifacts/issues/1822)) ([#1857](https://github.com/open-artifacts-ai/open-artifacts/issues/1857)) ([8ac2866](https://github.com/open-artifacts-ai/open-artifacts/commit/8ac286601b7d0eb248eeb919129d1c80f604c74b))
* **comments:** a reply can reach the agent that asked ([#1614](https://github.com/open-artifacts-ai/open-artifacts/issues/1614)) ([#1798](https://github.com/open-artifacts-ai/open-artifacts/issues/1798)) ([c898e2f](https://github.com/open-artifacts-ai/open-artifacts/commit/c898e2f21314aa722b8d2708a04e6c4ed05842aa))
* **comments:** Ask a question to the agent that asked ([#1794](https://github.com/open-artifacts-ai/open-artifacts/issues/1794)) ([#1868](https://github.com/open-artifacts-ai/open-artifacts/issues/1868)) ([4be5972](https://github.com/open-artifacts-ai/open-artifacts/commit/4be5972b29036814d2ebc22a2ea005b5cb851849))
* **dashboard:** first-run Get started checklist ([#1769](https://github.com/open-artifacts-ai/open-artifacts/issues/1769)) ([46a3220](https://github.com/open-artifacts-ai/open-artifacts/commit/46a322030771dbbce5fcba99c2665124640fb0e4))
* **viewer:** an agent's comment shows as the agent ([#1789](https://github.com/open-artifacts-ai/open-artifacts/issues/1789)) ([#1807](https://github.com/open-artifacts-ai/open-artifacts/issues/1807)) ([767b041](https://github.com/open-artifacts-ai/open-artifacts/commit/767b041adab110554b1849ab6c4c3215c0910ce8))


### Bug Fixes

* **billing:** the Business trial starts only on an announced invite or restore ([#1851](https://github.com/open-artifacts-ai/open-artifacts/issues/1851)) ([#1855](https://github.com/open-artifacts-ai/open-artifacts/issues/1855)) ([dc64e53](https://github.com/open-artifacts-ai/open-artifacts/commit/dc64e532b604dafa2286e5c3bdd5cfa22f1144f9))
* **bus:** a confirm whose outcome is unknown no longer says nothing changed ([#1861](https://github.com/open-artifacts-ai/open-artifacts/issues/1861)) ([#1869](https://github.com/open-artifacts-ai/open-artifacts/issues/1869)) ([9da1651](https://github.com/open-artifacts-ai/open-artifacts/commit/9da165134bea0dbfae510685db95b8dd57f0b25f))

## [0.141.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.140.0...v0.141.0) (2026-11-09)


### Features

* **asks:** Library asks work on a real instance ([#1623](https://github.com/open-artifacts-ai/open-artifacts/issues/1623)) ([#1806](https://github.com/open-artifacts-ai/open-artifacts/issues/1806)) ([dad5199](https://github.com/open-artifacts-ai/open-artifacts/commit/dad519977ab6e6fb652fbdaef41b288a1d9fe72b))
* **bus-cli:** install OpenClaw: plugin, skill, uninstall, status ([#1693](https://github.com/open-artifacts-ai/open-artifacts/issues/1693)) ([#1788](https://github.com/open-artifacts-ai/open-artifacts/issues/1788)) ([13c2259](https://github.com/open-artifacts-ai/open-artifacts/commit/13c22590b25e7ba60f2ca3170465306f94a872c3))
* **bus:** a restarted session keeps its plain roles ([#1816](https://github.com/open-artifacts-ai/open-artifacts/issues/1816)) ([#1866](https://github.com/open-artifacts-ai/open-artifacts/issues/1866)) ([04949f0](https://github.com/open-artifacts-ai/open-artifacts/commit/04949f08adcea7d845c240fa7297f322c79c406c))
* **bus:** agents can ask for role reach with a propose_reach tool ([#1346](https://github.com/open-artifacts-ai/open-artifacts/issues/1346)) ([#1867](https://github.com/open-artifacts-ai/open-artifacts/issues/1867)) ([d1b146c](https://github.com/open-artifacts-ai/open-artifacts/commit/d1b146ca78cd92e3a52863f856e88955b75d6a17))
* **bus:** Hermes sends the user-set session title as typed ([#1704](https://github.com/open-artifacts-ai/open-artifacts/issues/1704)) ([#1791](https://github.com/open-artifacts-ai/open-artifacts/issues/1791)) ([88494c2](https://github.com/open-artifacts-ai/open-artifacts/commit/88494c225dcc89b39bc806a7b750925854363eb1))
* **bus:** lead templates and a local check ([#1328](https://github.com/open-artifacts-ai/open-artifacts/issues/1328), PR 1) ([#1845](https://github.com/open-artifacts-ai/open-artifacts/issues/1845)) ([bbeec24](https://github.com/open-artifacts-ai/open-artifacts/commit/bbeec247c3b69b08eb71b49b116c3a108ea9afca))
* **bus:** list_agents folds away fallback-named rows into one count ([#1860](https://github.com/open-artifacts-ai/open-artifacts/issues/1860)) ([#1862](https://github.com/open-artifacts-ai/open-artifacts/issues/1862)) ([9d5ef45](https://github.com/open-artifacts-ai/open-artifacts/commit/9d5ef4515c7ba7a9687b00cec95b611e35a9a893))
* **bus:** role reach proposals and confirm ([#1346](https://github.com/open-artifacts-ai/open-artifacts/issues/1346)) ([#1823](https://github.com/open-artifacts-ai/open-artifacts/issues/1823)) ([8c27849](https://github.com/open-artifacts-ai/open-artifacts/commit/8c27849e8fa573bc941123dafb8f27fd944c4147))
* **comments:** @ hint in the placeholder and posted [@names](https://github.com/names) as chips ([#1795](https://github.com/open-artifacts-ai/open-artifacts/issues/1795)) ([#1811](https://github.com/open-artifacts-ai/open-artifacts/issues/1811)) ([b127f31](https://github.com/open-artifacts-ai/open-artifacts/commit/b127f310d4fd648ff4563995c80533fab413ead1))
* **comments:** an agent's comment shows as the agent ([#1789](https://github.com/open-artifacts-ai/open-artifacts/issues/1789)) ([#1800](https://github.com/open-artifacts-ai/open-artifacts/issues/1800)) ([5c88f88](https://github.com/open-artifacts-ai/open-artifacts/commit/5c88f88bd486848539043426b3ee8327616aa5e0))
* **comments:** drop Assign; @ menu online dots, mention chips and Will notify ([#1614](https://github.com/open-artifacts-ai/open-artifacts/issues/1614) C, [#1792](https://github.com/open-artifacts-ai/open-artifacts/issues/1792)) ([#1786](https://github.com/open-artifacts-ai/open-artifacts/issues/1786)) ([83798e6](https://github.com/open-artifacts-ai/open-artifacts/commit/83798e65789f21e3af8e41b10e6440b2cbdcc24b))
* **comments:** keep the quote highlighted while the comment is written ([#1834](https://github.com/open-artifacts-ai/open-artifacts/issues/1834)) ([#1850](https://github.com/open-artifacts-ai/open-artifacts/issues/1850)) ([2770229](https://github.com/open-artifacts-ai/open-artifacts/commit/277022908874242353ca515aa2f222b686e7956d))
* **dashboard:** billing banners and refusals say what happened and what to do ([#1839](https://github.com/open-artifacts-ai/open-artifacts/issues/1839), [#1840](https://github.com/open-artifacts-ai/open-artifacts/issues/1840), [#1841](https://github.com/open-artifacts-ai/open-artifacts/issues/1841), [#1843](https://github.com/open-artifacts-ai/open-artifacts/issues/1843), [#1844](https://github.com/open-artifacts-ai/open-artifacts/issues/1844)) ([#1854](https://github.com/open-artifacts-ai/open-artifacts/issues/1854)) ([68a7dab](https://github.com/open-artifacts-ai/open-artifacts/commit/68a7dab93af6c266bca9234e8b54c1509df3b548))
* **viewer:** N asks for you toolbar button and header count ([#1614](https://github.com/open-artifacts-ai/open-artifacts/issues/1614)) ([#1779](https://github.com/open-artifacts-ai/open-artifacts/issues/1779)) ([964d5be](https://github.com/open-artifacts-ai/open-artifacts/commit/964d5be59b6cbc3bfd95fd0018f872e472100103))
* **viewer:** presence animal icons ([#949](https://github.com/open-artifacts-ai/open-artifacts/issues/949) Task 8) ([#1710](https://github.com/open-artifacts-ai/open-artifacts/issues/1710)) ([183c5ff](https://github.com/open-artifacts-ai/open-artifacts/commit/183c5ffe52c4c47364910541dc8d15a6ad1fa24a))


### Bug Fixes

* **billing:** a month billing calls malformed no longer stops later usage reports ([#1492](https://github.com/open-artifacts-ai/open-artifacts/issues/1492)) ([#1821](https://github.com/open-artifacts-ai/open-artifacts/issues/1821)) ([11e2714](https://github.com/open-artifacts-ai/open-artifacts/commit/11e2714c1c159270f7a4c03afa5dba8b808c5540))
* **billing:** a passed Business trial is Solo until billing answers, not read-only ([#1756](https://github.com/open-artifacts-ai/open-artifacts/issues/1756)) ([#1831](https://github.com/open-artifacts-ai/open-artifacts/issues/1831)) ([f53a1b8](https://github.com/open-artifacts-ai/open-artifacts/commit/f53a1b8251efbd4aac5345dcd2dda7b03f4c004b))
* **bus-cli:** Hermes home on Windows is %LOCALAPPDATA%\hermes ([#1690](https://github.com/open-artifacts-ai/open-artifacts/issues/1690)) ([#1803](https://github.com/open-artifacts-ai/open-artifacts/issues/1803)) ([dbc47db](https://github.com/open-artifacts-ai/open-artifacts/commit/dbc47dbb8453c0a9cad7c55535e147fd1a8d16d9))
* **bus-daemon:** a revived socket's unnamed reply is refused at send time ([#1391](https://github.com/open-artifacts-ai/open-artifacts/issues/1391)) ([#1818](https://github.com/open-artifacts-ai/open-artifacts/issues/1818)) ([9ee9f67](https://github.com/open-artifacts-ai/open-artifacts/commit/9ee9f67a7b8e661b85312a1af5c3c6f141d2a132))
* **bus-hermes:** drain mail on turns Hermes prefixes with a recovery note ([#1689](https://github.com/open-artifacts-ai/open-artifacts/issues/1689)) ([#1784](https://github.com/open-artifacts-ai/open-artifacts/issues/1784)) ([9eb0924](https://github.com/open-artifacts-ai/open-artifacts/commit/9eb0924c2e683beb326132fb6eff9afbe00e5504))
* **bus:** a notice is not marked delivered to a daemon that can't read it ([#1827](https://github.com/open-artifacts-ai/open-artifacts/issues/1827)) ([a6bca30](https://github.com/open-artifacts-ai/open-artifacts/commit/a6bca306d9289582029b1be046f7cc055323e7e8))
* **bus:** a renamed Codex session shows its name ([#1748](https://github.com/open-artifacts-ai/open-artifacts/issues/1748)) ([#1847](https://github.com/open-artifacts-ai/open-artifacts/issues/1847)) ([bf9ff4a](https://github.com/open-artifacts-ai/open-artifacts/commit/bf9ff4ac5e93997f55a92c936886eb46eea270a6))
* **bus:** a role send to an away holder queues ([#1349](https://github.com/open-artifacts-ai/open-artifacts/issues/1349)) ([#1815](https://github.com/open-artifacts-ai/open-artifacts/issues/1815)) ([b7d6354](https://github.com/open-artifacts-ai/open-artifacts/commit/b7d6354bf8b2c6c5b1c0a4f5a993ee849350a0be))
* **bus:** follows follow a renamed session; dead follows free the cap ([#1766](https://github.com/open-artifacts-ai/open-artifacts/issues/1766)) ([#1781](https://github.com/open-artifacts-ai/open-artifacts/issues/1781)) ([4b7899a](https://github.com/open-artifacts-ai/open-artifacts/commit/4b7899abaf38eaba44347516649715f542bd6c6b))
* **bus:** hub-started closes never wait on a hung index ([#1749](https://github.com/open-artifacts-ai/open-artifacts/issues/1749)) ([#1824](https://github.com/open-artifacts-ai/open-artifacts/issues/1824)) ([d1dc793](https://github.com/open-artifacts-ai/open-artifacts/commit/d1dc793145f6885cca2b07e9be50aac6a3caadd2))
* **bus:** keep the usable part of a session name with refused characters ([#1480](https://github.com/open-artifacts-ai/open-artifacts/issues/1480)) ([#1864](https://github.com/open-artifacts-ai/open-artifacts/issues/1864)) ([1b0e419](https://github.com/open-artifacts-ai/open-artifacts/commit/1b0e419d953b826540785ed38022b0ea5e4e977c))
* **ci:** the release commit's run recognises itself from its own PR ([#1782](https://github.com/open-artifacts-ai/open-artifacts/issues/1782)) ([#1804](https://github.com/open-artifacts-ai/open-artifacts/issues/1804)) ([0dae53c](https://github.com/open-artifacts-ai/open-artifacts/commit/0dae53cb62f2fbae2d2f9580ee8d5e00fc1c4f6b))
* **comments:** a chosen pin mode holds, Esc is not taken from a default, older runtime still draws pins ([#1698](https://github.com/open-artifacts-ai/open-artifacts/issues/1698)) ([#1754](https://github.com/open-artifacts-ai/open-artifacts/issues/1754)) ([eb8a43d](https://github.com/open-artifacts-ai/open-artifacts/commit/eb8a43d5bd5d1cd7be4fe33bb6a1e24496a01e27))
* **comments:** an agent whose machine is away reads offline in the @ menu ([#1535](https://github.com/open-artifacts-ai/open-artifacts/issues/1535)) ([#1810](https://github.com/open-artifacts-ai/open-artifacts/issues/1810)) ([56008de](https://github.com/open-artifacts-ai/open-artifacts/commit/56008de08dabb4290d1d269b697318efad317418))
* **comments:** ask letters only when options need them; key on the decided line ([#1796](https://github.com/open-artifacts-ai/open-artifacts/issues/1796)) ([#1802](https://github.com/open-artifacts-ai/open-artifacts/issues/1802)) ([48b4b2f](https://github.com/open-artifacts-ai/open-artifacts/commit/48b4b2f9672171ab97cd9e502c78908387cedc39))
* **openclaw:** only the latest user run's model calls prove a root ([#1724](https://github.com/open-artifacts-ai/open-artifacts/issues/1724)) ([#1787](https://github.com/open-artifacts-ai/open-artifacts/issues/1787)) ([790fd58](https://github.com/open-artifacts-ai/open-artifacts/commit/790fd581780aed368754786dfd3b533cd3d5eed2))
* **runtime:** place the selection button again when a webfont swaps in ([#1648](https://github.com/open-artifacts-ai/open-artifacts/issues/1648)) ([#1758](https://github.com/open-artifacts-ai/open-artifacts/issues/1758)) ([5cc2b93](https://github.com/open-artifacts-ai/open-artifacts/commit/5cc2b93feb37094298526cdf670c8f30210b9145))

## [0.140.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.139.0...v0.140.0) (2026-11-09)


### Features

* **bus:** role reach REST routes and billing gate ([#1346](https://github.com/open-artifacts-ai/open-artifacts/issues/1346)) ([#1780](https://github.com/open-artifacts-ai/open-artifacts/issues/1780)) ([ab39a2b](https://github.com/open-artifacts-ai/open-artifacts/commit/ab39a2bd06cfa94fa23df167c9ee77cb90b0767f))
* **bus:** scoped role reach, hub core ([#1346](https://github.com/open-artifacts-ai/open-artifacts/issues/1346), PR 1) ([#1700](https://github.com/open-artifacts-ai/open-artifacts/issues/1700)) ([61d4db0](https://github.com/open-artifacts-ai/open-artifacts/commit/61d4db07805204adf76e670715794ba2531471b6))
* **comments:** @ menu lists the viewer's running agents; a mention follows ([#1535](https://github.com/open-artifacts-ai/open-artifacts/issues/1535)) ([#1768](https://github.com/open-artifacts-ai/open-artifacts/issues/1768)) ([b7139c7](https://github.com/open-artifacts-ai/open-artifacts/commit/b7139c73f70c4c46492593dc4968569ef77968cd))
* **comments:** tell the asker's agents when an ask is answered ([#1535](https://github.com/open-artifacts-ai/open-artifacts/issues/1535)) ([#1778](https://github.com/open-artifacts-ai/open-artifacts/issues/1778)) ([fc62dfa](https://github.com/open-artifacts-ai/open-artifacts/commit/fc62dfa972af13e011e27e9aaf1758b110562154))
* **mcp:** add_comment takes an ask ([#1535](https://github.com/open-artifacts-ai/open-artifacts/issues/1535)) ([#1772](https://github.com/open-artifacts-ai/open-artifacts/issues/1772)) ([a5a4aaf](https://github.com/open-artifacts-ai/open-artifacts/commit/a5a4aafd8fb6039158df15c925c4197d5ddbed6c))

## [0.139.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.138.0...v0.139.0) (2026-11-09)


### Features

* **bus:** follow, unfollow and following from the local client ([#1317](https://github.com/open-artifacts-ai/open-artifacts/issues/1317), step 2) ([#1767](https://github.com/open-artifacts-ai/open-artifacts/issues/1767)) ([c57475b](https://github.com/open-artifacts-ai/open-artifacts/commit/c57475bc1ebff5df6bbd3ca16919a1f4e204315a))

## [0.138.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.137.0...v0.138.0) (2026-11-09)


### Features

* **bus:** deliver server notices through the BusHub ([#1317](https://github.com/open-artifacts-ai/open-artifacts/issues/1317), step 1) ([#1746](https://github.com/open-artifacts-ai/open-artifacts/issues/1746)) ([f6a7e56](https://github.com/open-artifacts-ai/open-artifacts/commit/f6a7e561bc1cea1755bef02eeaeb35ebe0512f86))
* **library:** asks filters as chips ([#1614](https://github.com/open-artifacts-ai/open-artifacts/issues/1614)) ([#1761](https://github.com/open-artifacts-ai/open-artifacts/issues/1761)) ([52a4e04](https://github.com/open-artifacts-ai/open-artifacts/commit/52a4e04d5c89d3148f288f337ce7b01b7e318782))
* **provisioning-contract:** reserve look-alike and role slugs ([#1011](https://github.com/open-artifacts-ai/open-artifacts/issues/1011)) ([#1765](https://github.com/open-artifacts-ai/open-artifacts/issues/1765)) ([f20551d](https://github.com/open-artifacts-ai/open-artifacts/commit/f20551d49dec66e06d02dcf7702f81cc5b2dbf55))
* **viewer:** ask card follow-ups ([#1614](https://github.com/open-artifacts-ai/open-artifacts/issues/1614)) ([#1763](https://github.com/open-artifacts-ai/open-artifacts/issues/1763)) ([175744e](https://github.com/open-artifacts-ai/open-artifacts/commit/175744e3a9477842ddd9781e86c513c0abad3312))


### Bug Fixes

* **bus:** a restarted or moved session takes back its own name ([#1742](https://github.com/open-artifacts-ai/open-artifacts/issues/1742)) ([#1770](https://github.com/open-artifacts-ai/open-artifacts/issues/1770)) ([7c93390](https://github.com/open-artifacts-ai/open-artifacts/commit/7c93390c7c0285f7f90895f18bfd83ab065d48eb))
* **bus:** an expiry notice no longer claims 7 days passed ([#1760](https://github.com/open-artifacts-ai/open-artifacts/issues/1760)) ([#1773](https://github.com/open-artifacts-ai/open-artifacts/issues/1773)) ([60d5a15](https://github.com/open-artifacts-ai/open-artifacts/commit/60d5a1529a8e16866c68fc44c3a981706b91d53b))

## [0.137.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.136.1...v0.137.0) (2026-11-09)


### Features

* **bus:** Hermes habits only behind the user's --habits yes (habits.on marker) ([#1602](https://github.com/open-artifacts-ai/open-artifacts/issues/1602)) ([#1715](https://github.com/open-artifacts-ai/open-artifacts/issues/1715)) ([910a0f3](https://github.com/open-artifacts-ai/open-artifacts/commit/910a0f3bcc8b01a56ed6ad6fadda4615fe202dae))
* **bus:** OpenClaw plugin adapter and openclaw kind ([#1693](https://github.com/open-artifacts-ai/open-artifacts/issues/1693)) ([#1714](https://github.com/open-artifacts-ai/open-artifacts/issues/1714)) ([b26d6c8](https://github.com/open-artifacts-ai/open-artifacts/commit/b26d6c82809bedf2594ab463f708ccf4a9332202))
* **uploads:** verify optional client SHA-256 with R2 ([#1669](https://github.com/open-artifacts-ai/open-artifacts/issues/1669)) ([da8e78a](https://github.com/open-artifacts-ai/open-artifacts/commit/da8e78ac66c192b5ff4d646237965f055801c730))
* **viewer:** comments column starts closed ([#1731](https://github.com/open-artifacts-ai/open-artifacts/issues/1731)) ([#1747](https://github.com/open-artifacts-ai/open-artifacts/issues/1747)) ([383f8c3](https://github.com/open-artifacts-ai/open-artifacts/commit/383f8c3442a3750c53e0ee6c30c55c5a34488e98))


### Bug Fixes

* **billing:** Solo follow-ups: plan error for view-only editors, solo plan_limit tier, Solo trial date ([#1639](https://github.com/open-artifacts-ai/open-artifacts/issues/1639), [#1568](https://github.com/open-artifacts-ai/open-artifacts/issues/1568)) ([#1753](https://github.com/open-artifacts-ai/open-artifacts/issues/1753)) ([c625428](https://github.com/open-artifacts-ai/open-artifacts/commit/c625428a01bdd967a8e09fc872235027b42336e5))
* **setup:** default Codex CLI instructions to OAuth ([#1664](https://github.com/open-artifacts-ai/open-artifacts/issues/1664)) ([c8177c2](https://github.com/open-artifacts-ai/open-artifacts/commit/c8177c271069e62af02275096fbe77c7396f3d33))

## [0.136.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.136.0...v0.136.1) (2026-11-08)


### Bug Fixes

* **comments:** quotes on script-rendered text and every html entity ([#1735](https://github.com/open-artifacts-ai/open-artifacts/issues/1735)) ([#1737](https://github.com/open-artifacts-ai/open-artifacts/issues/1737)) ([0e89b29](https://github.com/open-artifacts-ai/open-artifacts/commit/0e89b298b211dd835a4a243dba932c978515bd91))

## [0.136.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.135.0...v0.136.0) (2026-11-07)


### Documentation

* **readme:** hosted code now lives in open-artifacts-cloud ([#1056](https://github.com/open-artifacts-ai/open-artifacts/issues/1056)) ([#1733](https://github.com/open-artifacts-ai/open-artifacts/issues/1733)) ([f1ce58b](https://github.com/open-artifacts-ai/open-artifacts/commit/f1ce58ba56782be6e2595c3b63c81ff0af699e57))

## [0.135.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.134.0...v0.135.0) (2026-11-07)


### Features

* **bus-protocol:** hub accepts agent kind openclaw ([#1693](https://github.com/open-artifacts-ai/open-artifacts/issues/1693), split A) ([#1725](https://github.com/open-artifacts-ai/open-artifacts/issues/1725)) ([c2f3656](https://github.com/open-artifacts-ai/open-artifacts/commit/c2f3656a28dfb78d2930b4892cfb2f57ba009b66))
* **bus:** PAT-callable /api/v1/bus/ping for the hosted canary ([#1299](https://github.com/open-artifacts-ai/open-artifacts/issues/1299), PR 3) ([#1682](https://github.com/open-artifacts-ai/open-artifacts/issues/1682)) ([36827c4](https://github.com/open-artifacts-ai/open-artifacts/commit/36827c42177ba9d07bc53e3b2645179819ac6f0b))
* **dashboard:** self-host upgrade banner with a copy-paste agent prompt ([#1628](https://github.com/open-artifacts-ai/open-artifacts/issues/1628)) ([#1691](https://github.com/open-artifacts-ai/open-artifacts/issues/1691)) ([52b8736](https://github.com/open-artifacts-ai/open-artifacts/commit/52b87364c416e25c3be3842b4d07b94f4a4a0264))
* **mcp:** list_comments, add_comment, resolve_comment and the comment notice ([#682](https://github.com/open-artifacts-ai/open-artifacts/issues/682)) ([#1644](https://github.com/open-artifacts-ai/open-artifacts/issues/1644)) ([d500100](https://github.com/open-artifacts-ai/open-artifacts/commit/d5001004c7b9a2e4e5ffc1ac94163258d2b72396))


### Bug Fixes

* **bus-cli:** Hermes install sweeps only stale staging; realpath the ~/.hermes check ([#1621](https://github.com/open-artifacts-ai/open-artifacts/issues/1621)) ([#1688](https://github.com/open-artifacts-ai/open-artifacts/issues/1688)) ([ad48f71](https://github.com/open-artifacts-ai/open-artifacts/commit/ad48f715192020e155d1146f7ac22b897675385c))
* **bus-daemon:** accept late acks while the link is live ([#1610](https://github.com/open-artifacts-ai/open-artifacts/issues/1610)) ([#1687](https://github.com/open-artifacts-ai/open-artifacts/issues/1687)) ([bb83f66](https://github.com/open-artifacts-ai/open-artifacts/commit/bb83f66a40ac4502a6d38f0b8444f701dd6001c0))
* **bus-hermes:** drain mail into gateway turns with group context or timestamps ([#1611](https://github.com/open-artifacts-ai/open-artifacts/issues/1611)) ([#1686](https://github.com/open-artifacts-ai/open-artifacts/issues/1686)) ([23602b4](https://github.com/open-artifacts-ai/open-artifacts/commit/23602b4a2467d59d17c591bf1354fa753d8240ee))
* **bus:** a Claude session's unchanged name never loops renames ([#1635](https://github.com/open-artifacts-ai/open-artifacts/issues/1635)) ([#1701](https://github.com/open-artifacts-ai/open-artifacts/issues/1701)) ([de9a517](https://github.com/open-artifacts-ai/open-artifacts/commit/de9a5175060df2bdc42c0169322dc4d92064d49e))
* **bus:** a pi session keeps its typed name on the bus ([#1635](https://github.com/open-artifacts-ai/open-artifacts/issues/1635)) ([#1703](https://github.com/open-artifacts-ai/open-artifacts/issues/1703)) ([e96522a](https://github.com/open-artifacts-ai/open-artifacts/commit/e96522a8f120f8f4e3fdd4b7aaa8bd50f8834d44))
* **comments:** pinned comments work on pages with &lt;br&gt; and &lt;hr&gt; ([#1718](https://github.com/open-artifacts-ai/open-artifacts/issues/1718)) ([#1722](https://github.com/open-artifacts-ai/open-artifacts/issues/1722)) ([d1bf7f6](https://github.com/open-artifacts-ai/open-artifacts/commit/d1bf7f6524a9ce79a86f54ae273b3e54a5b507bf))
* **comments:** pins start in Pin on images, keep the phone sheet short, and mark a changed pin ([#1696](https://github.com/open-artifacts-ai/open-artifacts/issues/1696)) ([cb851f5](https://github.com/open-artifacts-ai/open-artifacts/commit/cb851f55a840e9fe2e96dde5846a31b06594faf6))
* **dashboard:** disambiguate namespace component imports on macOS ([#1656](https://github.com/open-artifacts-ai/open-artifacts/issues/1656)) ([33f0335](https://github.com/open-artifacts-ai/open-artifacts/commit/33f03352bd493ad9267cd36543d732bf7b5abc95))
* **provision:** always write HOSTS on a mode change (P22, [#1593](https://github.com/open-artifacts-ai/open-artifacts/issues/1593)) ([#1695](https://github.com/open-artifacts-ai/open-artifacts/issues/1695)) ([10c032a](https://github.com/open-artifacts-ai/open-artifacts/commit/10c032a2182c933eac0b0d77ffa7cb9a7a4421b0))
* **redline:** read migrations from the repo root in schemaAhead ([#1692](https://github.com/open-artifacts-ai/open-artifacts/issues/1692)) ([#1694](https://github.com/open-artifacts-ai/open-artifacts/issues/1694)) ([d8359a4](https://github.com/open-artifacts-ai/open-artifacts/commit/d8359a406fc4c296f6ab7f4e27f0ea482dea6ca3))
* **runtime:** comment on a selection that spans several elements ([#1708](https://github.com/open-artifacts-ai/open-artifacts/issues/1708)) ([#1712](https://github.com/open-artifacts-ai/open-artifacts/issues/1712)) ([356ad2f](https://github.com/open-artifacts-ai/open-artifacts/commit/356ad2f8bd4d74bb184f5c1c7d0ba398626b416b))

## [0.134.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.133.0...v0.134.0) (2026-11-07)


### Features

* **billing:** Solo plan, public half: solo tier and view-only lock ([#1568](https://github.com/open-artifacts-ai/open-artifacts/issues/1568)) ([#1633](https://github.com/open-artifacts-ai/open-artifacts/issues/1633)) ([f81f676](https://github.com/open-artifacts-ai/open-artifacts/commit/f81f67646d4d5b2966cc49aa8b19f06ad92fa514))
* **bus-cli:** always-on bus habits, written only with the user's yes ([#1583](https://github.com/open-artifacts-ai/open-artifacts/issues/1583)) ([#1638](https://github.com/open-artifacts-ai/open-artifacts/issues/1638)) ([5a92182](https://github.com/open-artifacts-ai/open-artifacts/commit/5a92182eb305e74b8db047a88fc466ce9e8be9d8))
* **comments:** pins on images and PDFs ([#1490](https://github.com/open-artifacts-ai/open-artifacts/issues/1490)) ([#1589](https://github.com/open-artifacts-ai/open-artifacts/issues/1589)) ([83cbba2](https://github.com/open-artifacts-ai/open-artifacts/commit/83cbba276adfa6d8287e61fb971f3f7e5818e3fb))
* **comments:** version contentHash; server stamps pin hashes ([#1490](https://github.com/open-artifacts-ai/open-artifacts/issues/1490)) ([#1622](https://github.com/open-artifacts-ai/open-artifacts/issues/1622)) ([30a979f](https://github.com/open-artifacts-ai/open-artifacts/commit/30a979fcedf4fe83225257e1dda66e2ddaaac677))
* **dashboard:** Plan and billing screens; paused Solo controls ([#953](https://github.com/open-artifacts-ai/open-artifacts/issues/953), [#1639](https://github.com/open-artifacts-ai/open-artifacts/issues/1639)) ([#1676](https://github.com/open-artifacts-ai/open-artifacts/issues/1676)) ([41ba652](https://github.com/open-artifacts-ai/open-artifacts/commit/41ba6526d2bd1a6eefe70ccaff8287cc537616a5))
* **dashboard:** uploads open images, and a HEIC photo becomes a JPEG ([#1654](https://github.com/open-artifacts-ai/open-artifacts/issues/1654)) ([6537711](https://github.com/open-artifacts-ai/open-artifacts/commit/653771133a2401c18f050a4356090b87225fa082))
* **skill:** terse background output, wait timeouts, and the installer's habits question ([#1578](https://github.com/open-artifacts-ai/open-artifacts/issues/1578)) ([6013a63](https://github.com/open-artifacts-ai/open-artifacts/commit/6013a63309d7abb680ddf6ff02ff9f53dfb6aee6))


### Bug Fixes

* **bus:** a pi session rename reaches the hub ([#1635](https://github.com/open-artifacts-ai/open-artifacts/issues/1635)) ([#1646](https://github.com/open-artifacts-ai/open-artifacts/issues/1646)) ([c057292](https://github.com/open-artifacts-ai/open-artifacts/commit/c0572925b981947ee6ec0800bd8c681283530679))
* **bus:** a session rename after connect reaches the hub ([#1635](https://github.com/open-artifacts-ai/open-artifacts/issues/1635)) ([#1636](https://github.com/open-artifacts-ai/open-artifacts/issues/1636)) ([fd5c528](https://github.com/open-artifacts-ai/open-artifacts/commit/fd5c528cfc77a081e5d6de859444c5e27dabb30b))
* **bus:** long-lived bus sockets stay in the install index, so suspend closes them ([#1299](https://github.com/open-artifacts-ai/open-artifacts/issues/1299), PR 1) ([#1609](https://github.com/open-artifacts-ai/open-artifacts/issues/1609)) ([21ff37e](https://github.com/open-artifacts-ai/open-artifacts/commit/21ff37e064cfa12108ded2292936f22e8c306cfb))
* **bus:** no work outlives a closed bus socket at test teardown ([#1299](https://github.com/open-artifacts-ai/open-artifacts/issues/1299)) ([#1652](https://github.com/open-artifacts-ai/open-artifacts/issues/1652)) ([a9f0ee5](https://github.com/open-artifacts-ai/open-artifacts/commit/a9f0ee56037c210f96be4cb7e2c7cf2ca4b45cea))
* **bus:** the [#1453](https://github.com/open-artifacts-ai/open-artifacts/issues/1453) polish pass on the Agents and Machines pages ([#1650](https://github.com/open-artifacts-ai/open-artifacts/issues/1650)) ([2740258](https://github.com/open-artifacts-ai/open-artifacts/commit/2740258a2a174b54410add27a9017af8a30543bd))
* **comments:** load agents on composer focus so Assign to shows without typing @ ([#1653](https://github.com/open-artifacts-ai/open-artifacts/issues/1653)) ([0d84c0c](https://github.com/open-artifacts-ai/open-artifacts/commit/0d84c0c8f20c626cc877ff91e7615df5ddacbef1))
* **dashboard:** clearing the search box returns to the library ([#1640](https://github.com/open-artifacts-ai/open-artifacts/issues/1640)) ([#1641](https://github.com/open-artifacts-ai/open-artifacts/issues/1641)) ([f64459d](https://github.com/open-artifacts-ai/open-artifacts/commit/f64459de065af6f5706f165469b27070e251419a))
* **dashboard:** member Agents page wraps its command and client tabs at 390px ([#1634](https://github.com/open-artifacts-ai/open-artifacts/issues/1634)) ([303c2f0](https://github.com/open-artifacts-ai/open-artifacts/commit/303c2f01e02b2c2b63f260d4ba7142ccd4981262))
* **dashboard:** plan page phone table cue, lapsed note ([#1677](https://github.com/open-artifacts-ai/open-artifacts/issues/1677)) ([#1679](https://github.com/open-artifacts-ai/open-artifacts/issues/1679)) ([ed7374e](https://github.com/open-artifacts-ai/open-artifacts/commit/ed7374e59fc08ea5c691b34cfae9fe7ef4b911cc))
* **dashboard:** plan table fade only while it can scroll ([#1680](https://github.com/open-artifacts-ai/open-artifacts/issues/1680)) ([#1683](https://github.com/open-artifacts-ai/open-artifacts/issues/1683)) ([68d535d](https://github.com/open-artifacts-ai/open-artifacts/commit/68d535d46ab3bb0941f005f5537757aa07d4da60))
* **runtime:** selection Comment button matches the design and the viewer theme ([#1647](https://github.com/open-artifacts-ai/open-artifacts/issues/1647)) ([8faee8f](https://github.com/open-artifacts-ai/open-artifacts/commit/8faee8fc76c903a3deba1b480b509fd411b82ad5))
* **viewer:** comments P2 design gaps (composer row, tab order, column default, full-screen toolbar) ([#1649](https://github.com/open-artifacts-ai/open-artifacts/issues/1649)) ([e21015a](https://github.com/open-artifacts-ai/open-artifacts/commit/e21015a5c9290adce20af464a014bf3919f32664))
* **viewer:** comments P3 design gaps (avatars, resolved line, via inline, column, phone sheet) ([#1651](https://github.com/open-artifacts-ai/open-artifacts/issues/1651)) ([d011cc7](https://github.com/open-artifacts-ai/open-artifacts/commit/d011cc78b72462470fb62bde873741680b7fdf98))

## [0.133.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.132.1...v0.133.0) (2026-11-06)


### Features

* **bus:** Hermes Agent plugin adapter and hermes kind ([#1602](https://github.com/open-artifacts-ai/open-artifacts/issues/1602)) ([#1607](https://github.com/open-artifacts-ai/open-artifacts/issues/1607)) ([755e55d](https://github.com/open-artifacts-ai/open-artifacts/commit/755e55df781d17a798661eb3ed0514315c3b2457))
* **dashboard:** asks and [@mentions](https://github.com/mentions) on the artifact page ([#1535](https://github.com/open-artifacts-ai/open-artifacts/issues/1535)) ([#1612](https://github.com/open-artifacts-ai/open-artifacts/issues/1612)) ([c82d7e5](https://github.com/open-artifacts-ai/open-artifacts/commit/c82d7e5e4bca9a874ef8c611b1c6cbdc0c32403b))
* **mcp:** tool descriptions start with "Open Artifacts:"; publish errors say what to do next ([#1540](https://github.com/open-artifacts-ai/open-artifacts/issues/1540)) ([#1613](https://github.com/open-artifacts-ai/open-artifacts/issues/1613)) ([03ea4e6](https://github.com/open-artifacts-ai/open-artifacts/commit/03ea4e63c2fa0a332b39c8a175f71ab030d04c09))
* **server:** comments store and REST ([#682](https://github.com/open-artifacts-ai/open-artifacts/issues/682)) ([#1496](https://github.com/open-artifacts-ai/open-artifacts/issues/1496)) ([d33ea44](https://github.com/open-artifacts-ai/open-artifacts/commit/d33ea44381aecf1503ba51eae4ccd35308570e85))


### Bug Fixes

* **redline:** P22 names why a restored install isn't serving; dispatch Workers Logs ([#1593](https://github.com/open-artifacts-ai/open-artifacts/issues/1593)) ([#1616](https://github.com/open-artifacts-ai/open-artifacts/issues/1616)) ([89c645e](https://github.com/open-artifacts-ai/open-artifacts/commit/89c645e4ba2329d21cccaf1fd927699239dc1bf0))

## [0.132.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.132.0...v0.132.1) (2026-11-06)


### Bug Fixes

* **bus:** rate-limit role and link writes; revoking a credential expires its proposals ([#1358](https://github.com/open-artifacts-ai/open-artifacts/issues/1358), [#1403](https://github.com/open-artifacts-ai/open-artifacts/issues/1403)) ([#1601](https://github.com/open-artifacts-ai/open-artifacts/issues/1601)) ([f5108f7](https://github.com/open-artifacts-ai/open-artifacts/commit/f5108f7a93c8466270ab18b9c177e28f6354d47f))

## [0.132.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.131.1...v0.132.0) (2026-11-06)


### Features

* **billing:** hosted billing stack (inert; for the cloud sync) ([#1591](https://github.com/open-artifacts-ai/open-artifacts/issues/1591)) ([123915f](https://github.com/open-artifacts-ai/open-artifacts/commit/123915fb2201faa8da0f16e616563597db6d7692))
* publish with expectedVersion and small edits ([#1216](https://github.com/open-artifacts-ai/open-artifacts/issues/1216), [#1540](https://github.com/open-artifacts-ai/open-artifacts/issues/1540)) ([#1548](https://github.com/open-artifacts-ai/open-artifacts/issues/1548)) ([7421670](https://github.com/open-artifacts-ai/open-artifacts/commit/7421670672e7d3281ada17d4a9532300fe3e7a99))
* **shared:** asks and [@mentions](https://github.com/mentions) contract for comments ([#1535](https://github.com/open-artifacts-ai/open-artifacts/issues/1535)) ([#1587](https://github.com/open-artifacts-ai/open-artifacts/issues/1587)) ([f8b3ec9](https://github.com/open-artifacts-ai/open-artifacts/commit/f8b3ec9bf87caac5581ecd1b8ee87454124c21d4))


### Bug Fixes

* **bus-daemon:** c12 link-drop test no longer advances the faked clock ([#1522](https://github.com/open-artifacts-ai/open-artifacts/issues/1522)) ([#1599](https://github.com/open-artifacts-ai/open-artifacts/issues/1599)) ([c91ff73](https://github.com/open-artifacts-ai/open-artifacts/commit/c91ff73d8115055ace1754aec8132b2edd33ddf6))
* **bus:** confirm links carry their secret in the URL fragment ([#1426](https://github.com/open-artifacts-ai/open-artifacts/issues/1426)) ([#1586](https://github.com/open-artifacts-ai/open-artifacts/issues/1586)) ([a02c182](https://github.com/open-artifacts-ai/open-artifacts/commit/a02c182de5271197ac28105ecc96212c8fefd93e))
* **redline:** T19 transport resets are infra, named ([#1596](https://github.com/open-artifacts-ai/open-artifacts/issues/1596)) ([#1597](https://github.com/open-artifacts-ai/open-artifacts/issues/1597)) ([907af1e](https://github.com/open-artifacts-ai/open-artifacts/commit/907af1eced6b3633f7c5a5bdbb02c93e76f7b951))
* **server:** deterministic search order on bm25 ties (unbreaks main) ([#1598](https://github.com/open-artifacts-ai/open-artifacts/issues/1598)) ([c1a2ef3](https://github.com/open-artifacts-ai/open-artifacts/commit/c1a2ef31590e93d1e3462ae6c67e8a503688a8c3))

## [0.131.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.131.0...v0.131.1) (2026-11-06)


### Bug Fixes

* **bus-daemon:** hold a /clear handover until hello_ok ([#1582](https://github.com/open-artifacts-ai/open-artifacts/issues/1582)) ([#1585](https://github.com/open-artifacts-ai/open-artifacts/issues/1585)) ([3b88a40](https://github.com/open-artifacts-ai/open-artifacts/commit/3b88a4075db340825bac652d50d30b9467bb1846))
* **server:** search ranks title matches first ([#1554](https://github.com/open-artifacts-ai/open-artifacts/issues/1554)) ([#1555](https://github.com/open-artifacts-ai/open-artifacts/issues/1555)) ([a21f50c](https://github.com/open-artifacts-ai/open-artifacts/commit/a21f50cea87c91b3b40288b984849c227df27a93))

## [0.131.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.130.0...v0.131.0) (2026-11-06)


### Features

* **bus:** oa-bus link via a confirm link; adapters show linked agents ([#1567](https://github.com/open-artifacts-ai/open-artifacts/issues/1567), PR 2 of 3) ([#1579](https://github.com/open-artifacts-ai/open-artifacts/issues/1579)) ([260cf15](https://github.com/open-artifacts-ai/open-artifacts/commit/260cf153dd94d1b487831cf7bf2146051365bde8))

## [0.130.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.129.0...v0.130.0) (2026-11-06)


### Features

* **dashboard:** link two bus namespaces from Agents › Namespaces ([#1567](https://github.com/open-artifacts-ai/open-artifacts/issues/1567)) ([#1577](https://github.com/open-artifacts-ai/open-artifacts/issues/1577)) ([b48b57e](https://github.com/open-artifacts-ai/open-artifacts/commit/b48b57e8d97e2666f2a3ea1832c2167b888706c0))
* **viewer:** sign-up nudge for signed-out and guest viewers on hosted ([#1564](https://github.com/open-artifacts-ai/open-artifacts/issues/1564)) ([#1576](https://github.com/open-artifacts-ai/open-artifacts/issues/1576)) ([1f2545f](https://github.com/open-artifacts-ai/open-artifacts/commit/1f2545f0ee66680b569fb08a384eec0b4c918aa5))

## [0.129.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.128.0...v0.129.0) (2026-11-06)


### Features

* **bus:** link two namespaces on the hub ([#1567](https://github.com/open-artifacts-ai/open-artifacts/issues/1567), PR 1 of 3) ([#1572](https://github.com/open-artifacts-ai/open-artifacts/issues/1572)) ([e6dad03](https://github.com/open-artifacts-ai/open-artifacts/commit/e6dad03e879496a33319567ce41570bd04f3152c))

## [0.128.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.127.0...v0.128.0) (2026-11-06)


### ⚠ BREAKING CHANGES

* **bus:** A folder that set its namespace in .oa-bus.json joins its derived namespace until you run: oa-bus namespace approve <dir>

### Bug Fixes

* **bus:** a .oa-bus.json namespace takes effect only after the user approves it ([#1525](https://github.com/open-artifacts-ai/open-artifacts/issues/1525)) ([#1569](https://github.com/open-artifacts-ai/open-artifacts/issues/1569)) ([bb2ac29](https://github.com/open-artifacts-ai/open-artifacts/commit/bb2ac295bf42fb24a78932f1db059c4641debd2f))
* **comments:** mock permissions follow the server; two-line author line; older-version badge ([#1529](https://github.com/open-artifacts-ai/open-artifacts/issues/1529)) ([#1549](https://github.com/open-artifacts-ai/open-artifacts/issues/1549)) ([d31d5af](https://github.com/open-artifacts-ai/open-artifacts/commit/d31d5af1eabadfcb4f61f458747fd08419325741))

## [0.127.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.126.0...v0.127.0) (2026-11-06)


### Features

* **bus:** install the skill beside the bus tools ([#1456](https://github.com/open-artifacts-ai/open-artifacts/issues/1456)) ([#1551](https://github.com/open-artifacts-ai/open-artifacts/issues/1551)) ([ffae385](https://github.com/open-artifacts-ai/open-artifacts/commit/ffae38543d764388fb846a25d1683ad8668b497b))


### Bug Fixes

* **dashboard:** plan copy before the trial, admin wording, suspended ([#1518](https://github.com/open-artifacts-ai/open-artifacts/issues/1518)) ([#1560](https://github.com/open-artifacts-ai/open-artifacts/issues/1560)) ([c257ffd](https://github.com/open-artifacts-ai/open-artifacts/commit/c257ffda657935a5cf3cf8d8bb37d23aabaafd43))
* **directory:** status reports the mode the DO follows ([#860](https://github.com/open-artifacts-ai/open-artifacts/issues/860)) ([#1562](https://github.com/open-artifacts-ai/open-artifacts/issues/1562)) ([8f6525e](https://github.com/open-artifacts-ai/open-artifacts/commit/8f6525efe3bdeec9604768b4af95658d3ad46880))

## [0.126.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.125.0...v0.126.0) (2026-11-06)


### Features

* **ci:** the deploy refuses a token that is not the env's pinned deploy token ([#1545](https://github.com/open-artifacts-ai/open-artifacts/issues/1545)) ([7226d35](https://github.com/open-artifacts-ai/open-artifacts/commit/7226d3573b3c3e767203ffff9c3e9dfc6ebcdfa8))

## [0.125.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.124.0...v0.125.0) (2026-11-05)


### Features

* **comments:** runtime view mode for viewers who can't comment; Design polish ([#1491](https://github.com/open-artifacts-ai/open-artifacts/issues/1491), [#1529](https://github.com/open-artifacts-ai/open-artifacts/issues/1529)) ([#1531](https://github.com/open-artifacts-ai/open-artifacts/issues/1531)) ([aa41cbe](https://github.com/open-artifacts-ai/open-artifacts/commit/aa41cbe4cadc2c804a12ec5cc062955b33df7b0e))
* **skill:** publish a file in one call, and with this instance's tools ([#1540](https://github.com/open-artifacts-ai/open-artifacts/issues/1540)) ([#1542](https://github.com/open-artifacts-ai/open-artifacts/issues/1542)) ([f5e7a70](https://github.com/open-artifacts-ai/open-artifacts/commit/f5e7a70631295e3fb593374a8e809e0aaf732f79))


### Bug Fixes

* **bus:** show refused config files with their fix; accept a group-writable file you own ([#1527](https://github.com/open-artifacts-ai/open-artifacts/issues/1527)) ([#1530](https://github.com/open-artifacts-ai/open-artifacts/issues/1530)) ([bf0a895](https://github.com/open-artifacts-ai/open-artifacts/commit/bf0a895034047c750889550359763cbfd0beedaf))
* **ci:** hosted-publish resolves a release from a failed release-please run ([#1524](https://github.com/open-artifacts-ai/open-artifacts/issues/1524)) ([fdca013](https://github.com/open-artifacts-ai/open-artifacts/commit/fdca0139a3d4fdafd5df979d1cbac2f15ffb2f4d))

## [0.124.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.123.0...v0.124.0) (2026-11-05)


### Features

* **skill:** render /skill.md for one harness ([#1456](https://github.com/open-artifacts-ai/open-artifacts/issues/1456)) ([#1481](https://github.com/open-artifacts-ai/open-artifacts/issues/1481)) ([938b49c](https://github.com/open-artifacts-ai/open-artifacts/commit/938b49c9c193383998a082b72013c1b03a1025e7))

## [0.123.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.122.0...v0.123.0) (2026-11-05)


### Features

* **bus:** lasting mailboxes, hub retention core ([#1295](https://github.com/open-artifacts-ai/open-artifacts/issues/1295)) ([#1495](https://github.com/open-artifacts-ai/open-artifacts/issues/1495)) ([b492ed1](https://github.com/open-artifacts-ai/open-artifacts/commit/b492ed1c442bb9a7c4d019b8d1e9dd19650f7bd5))


### Bug Fixes

* **ci:** release gate requires the deploy's jobs, not the whole release-please run ([#1519](https://github.com/open-artifacts-ai/open-artifacts/issues/1519)) ([ff4453d](https://github.com/open-artifacts-ai/open-artifacts/commit/ff4453d553636df2a595ae36ee18c1f4e06e6c4e))

## [0.122.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.121.1...v0.122.0) (2026-11-05)


### Features

* **billing:** hosted plan enforcement, creator count and billing routes (server) ([#1493](https://github.com/open-artifacts-ai/open-artifacts/issues/1493)) ([a172ddd](https://github.com/open-artifacts-ai/open-artifacts/commit/a172ddd6920ca3abbb8d14368772f19c36822450))
* **dashboard:** comments panel in the viewer shell ([#682](https://github.com/open-artifacts-ai/open-artifacts/issues/682)) ([#1497](https://github.com/open-artifacts-ai/open-artifacts/issues/1497)) ([9bee74e](https://github.com/open-artifacts-ai/open-artifacts/commit/9bee74e67ec31ab8252be01edaeb252207541235))
* **provision:** release key rotation support ([#1056](https://github.com/open-artifacts-ai/open-artifacts/issues/1056)) ([#1483](https://github.com/open-artifacts-ai/open-artifacts/issues/1483)) ([d7d1dcc](https://github.com/open-artifacts-ai/open-artifacts/commit/d7d1dcca9002eabcb29ee5377034babd0fe6d277))
* **scheduler:** prod's fleet on: canary set, smoke required ([#1454](https://github.com/open-artifacts-ai/open-artifacts/issues/1454)) ([6bfcf04](https://github.com/open-artifacts-ai/open-artifacts/commit/6bfcf047f8f675325829d6a1c7932e3abd51098d))
* **shared:** comments contract: schemas, routes, errors, events frame, mocks ([#682](https://github.com/open-artifacts-ai/open-artifacts/issues/682)) ([#1489](https://github.com/open-artifacts-ai/open-artifacts/issues/1489)) ([e94b147](https://github.com/open-artifacts-ai/open-artifacts/commit/e94b1476454b79dfb129619f4720928f457f3cb3))
* viewer presence contract and roster builder ([#539](https://github.com/open-artifacts-ai/open-artifacts/issues/539) Tasks 1-2) ([#1510](https://github.com/open-artifacts-ai/open-artifacts/issues/1510)) ([107e3d7](https://github.com/open-artifacts-ai/open-artifacts/commit/107e3d7c41e8c74e62d7cb85f1f227b6600abd3e))


### Bug Fixes

* **bus:** carry OA_BUS_HOME into harness entries for a non-default home ([#1443](https://github.com/open-artifacts-ai/open-artifacts/issues/1443)) ([#1475](https://github.com/open-artifacts-ai/open-artifacts/issues/1475)) ([971b42d](https://github.com/open-artifacts-ai/open-artifacts/commit/971b42d9145d6a8b42221df68cb4ed57353ad9c3))
* **bus:** prefix Pi tool names; Claude's MCP server offers nothing elsewhere ([#1448](https://github.com/open-artifacts-ai/open-artifacts/issues/1448)) ([#1464](https://github.com/open-artifacts-ai/open-artifacts/issues/1464)) ([518e27f](https://github.com/open-artifacts-ai/open-artifacts/commit/518e27f0da8a258d1294b79883841364fa62f3c0))
* **bus:** revoking a machine frees the names its agents held ([#1448](https://github.com/open-artifacts-ai/open-artifacts/issues/1448)) ([#1450](https://github.com/open-artifacts-ai/open-artifacts/issues/1450)) ([7d1922b](https://github.com/open-artifacts-ai/open-artifacts/commit/7d1922bef5bda0e9d0e6827441b692fec6f8fd6d))
* **directory:** audit a blocked sync revive and document the way back ([#1145](https://github.com/open-artifacts-ai/open-artifacts/issues/1145)) ([#1463](https://github.com/open-artifacts-ai/open-artifacts/issues/1463)) ([fd22a67](https://github.com/open-artifacts-ai/open-artifacts/commit/fd22a67d297b5de2a136e9549960f8374c1dfb48))
* **provapi:** prod_dirty clears after a later done upgrade or rollback ([#1506](https://github.com/open-artifacts-ai/open-artifacts/issues/1506)) ([c0ac03e](https://github.com/open-artifacts-ai/open-artifacts/commit/c0ac03eb529d78e328c4cb8e2e3f206dece7f2e3))
* **provision:** a retry re-takes its lease; stale attempts fenced before Cloudflare writes ([#1326](https://github.com/open-artifacts-ai/open-artifacts/issues/1326)) ([#1498](https://github.com/open-artifacts-ai/open-artifacts/issues/1498)) ([38cbb99](https://github.com/open-artifacts-ai/open-artifacts/commit/38cbb99d784c43c3437fb5ea0c1f9cc0620052cd))
* **server:** publicName catches a full-width @ ([#1505](https://github.com/open-artifacts-ai/open-artifacts/issues/1505)) ([#1508](https://github.com/open-artifacts-ai/open-artifacts/issues/1508)) ([d12d929](https://github.com/open-artifacts-ai/open-artifacts/commit/d12d9290249376b9add72990bd645a297332053b))
* **users:** anonymous readers never get a name containing @ ([#1107](https://github.com/open-artifacts-ai/open-artifacts/issues/1107)) ([#1460](https://github.com/open-artifacts-ai/open-artifacts/issues/1460)) ([3d00024](https://github.com/open-artifacts-ai/open-artifacts/commit/3d00024baef5248d8f85f24d8493331bf902b23c))

## [0.121.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.121.0...v0.121.1) (2026-11-05)


### Bug Fixes

* **bus:** install findings from the machine cutover ([#1448](https://github.com/open-artifacts-ai/open-artifacts/issues/1448)) ([#1477](https://github.com/open-artifacts-ai/open-artifacts/issues/1477)) ([ed8689a](https://github.com/open-artifacts-ai/open-artifacts/commit/ed8689a6bb411386c0786111e631dcf001e34045))

## [0.121.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.120.0...v0.121.0) (2026-11-05)


### Features

* **skill:** name the bus tools each harness has ([#1321](https://github.com/open-artifacts-ai/open-artifacts/issues/1321)) ([#1472](https://github.com/open-artifacts-ai/open-artifacts/issues/1472)) ([443001b](https://github.com/open-artifacts-ai/open-artifacts/commit/443001b8d1988209403531107188754d54f97ca2))

## [0.120.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.119.0...v0.120.0) (2026-11-05)


### Features

* **runtime,shared:** comment anchoring, selection, highlights and pins in the frame ([#682](https://github.com/open-artifacts-ai/open-artifacts/issues/682)) ([#1471](https://github.com/open-artifacts-ai/open-artifacts/issues/1471)) ([d0635a2](https://github.com/open-artifacts-ai/open-artifacts/commit/d0635a2b6b7279cb17162e12f2b1eb3ee301f30d))

## [0.119.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.118.1...v0.119.0) (2026-11-05)


### Features

* **dashboard:** Agents page and Settings › Machines, from Design's option 1 ([#1293](https://github.com/open-artifacts-ai/open-artifacts/issues/1293)) ([#1449](https://github.com/open-artifacts-ai/open-artifacts/issues/1449)) ([ce253cf](https://github.com/open-artifacts-ai/open-artifacts/commit/ce253cfaec838efee4ca2d49a946cd96f836be07))

## [0.118.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.118.0...v0.118.1) (2026-11-05)


### Bug Fixes

* **provision,provisioner:** a DO-rule refusal halts the fleet naming the step release ([#1343](https://github.com/open-artifacts-ai/open-artifacts/issues/1343)) ([#1442](https://github.com/open-artifacts-ai/open-artifacts/issues/1442)) ([e31d3bd](https://github.com/open-artifacts-ai/open-artifacts/commit/e31d3bdae44891eac130930c1fdc5c4dfa710c87))

## [0.118.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.117.0...v0.118.0) (2026-11-05)


### Features

* **scheduler:** a canary smoke replaces the fleet soak ([#1343](https://github.com/open-artifacts-ai/open-artifacts/issues/1343)) ([#1380](https://github.com/open-artifacts-ai/open-artifacts/issues/1380)) ([64d1863](https://github.com/open-artifacts-ai/open-artifacts/commit/64d1863c447c96c6f2430ffd113ed16e73eb6a52))


### Bug Fixes

* **setup:** an upgrade refuses when the deployed version is unknown ([#1427](https://github.com/open-artifacts-ai/open-artifacts/issues/1427)) ([#1433](https://github.com/open-artifacts-ai/open-artifacts/issues/1433)) ([2f092af](https://github.com/open-artifacts-ai/open-artifacts/commit/2f092af40c0e86b2f1aaf1583ea9dbf73b889737))

## [0.117.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.116.0...v0.117.0) (2026-11-05)


### Features

* **skill:** report a lost tool, don't route around it ([#1321](https://github.com/open-artifacts-ai/open-artifacts/issues/1321)) ([#1435](https://github.com/open-artifacts-ai/open-artifacts/issues/1435)) ([1c743be](https://github.com/open-artifacts-ai/open-artifacts/commit/1c743bead2fd92bfa04cb63caba7ec9609b3ff42))

## [0.116.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.115.0...v0.116.0) (2026-11-05)


### Features

* **admin:** Upgrade and Create hide releases newer than the platform ([31da451](https://github.com/open-artifacts-ai/open-artifacts/commit/31da4517165c1e16680635ce8e6dce3eb3f6f5ba))
* **admin:** Upgrade and Create hide releases newer than the platform ([#1384](https://github.com/open-artifacts-ai/open-artifacts/issues/1384)) ([#1397](https://github.com/open-artifacts-ai/open-artifacts/issues/1397)) ([31da451](https://github.com/open-artifacts-ai/open-artifacts/commit/31da4517165c1e16680635ce8e6dce3eb3f6f5ba))
* **provisioning:** /releases names the platform's release ([#1384](https://github.com/open-artifacts-ai/open-artifacts/issues/1384)) ([#1393](https://github.com/open-artifacts-ai/open-artifacts/issues/1393)) ([7f1de9f](https://github.com/open-artifacts-ai/open-artifacts/commit/7f1de9f9e174462e283b4428d59547fd0e19826c))
* **server:** bind BUS_HUB, so /bus serves ([#1315](https://github.com/open-artifacts-ai/open-artifacts/issues/1315)) ([#1425](https://github.com/open-artifacts-ai/open-artifacts/issues/1425)) ([e26a296](https://github.com/open-artifacts-ai/open-artifacts/commit/e26a29699d302b898ce8f567b3ceb1ea22f53066))
* **server:** propose role changes over MCP, confirm by link ([#1372](https://github.com/open-artifacts-ai/open-artifacts/issues/1372)) ([#1402](https://github.com/open-artifacts-ai/open-artifacts/issues/1402)) ([e3ea6d4](https://github.com/open-artifacts-ai/open-artifacts/commit/e3ea6d40dc961fdc66149fdcb8696cfe8e58ad90))
* **skill:** a peer's report of approval is never approval ([#1321](https://github.com/open-artifacts-ai/open-artifacts/issues/1321)) ([#1407](https://github.com/open-artifacts-ai/open-artifacts/issues/1407)) ([6dd4cb7](https://github.com/open-artifacts-ai/open-artifacts/commit/6dd4cb73e60cefbb13c1cb1b6c95d66d4df96a06))
* **skill:** make the description fire on agent collaboration ([#1321](https://github.com/open-artifacts-ai/open-artifacts/issues/1321)) ([#1395](https://github.com/open-artifacts-ai/open-artifacts/issues/1395)) ([d7aa36a](https://github.com/open-artifacts-ai/open-artifacts/commit/d7aa36a9cf93fcd6564fbf335128bcefc7f3eab6))
* **skill:** spell out the parent link, the flake rerun and open items ([#1321](https://github.com/open-artifacts-ai/open-artifacts/issues/1321)) ([#1396](https://github.com/open-artifacts-ai/open-artifacts/issues/1396)) ([f2c8e6d](https://github.com/open-artifacts-ai/open-artifacts/commit/f2c8e6d7ec911096bb38f053e5cff4d816bc557e))
* **skill:** teach the collaboration habits the skill was missing ([#1321](https://github.com/open-artifacts-ai/open-artifacts/issues/1321)) ([#1362](https://github.com/open-artifacts-ai/open-artifacts/issues/1362)) ([1b5a70b](https://github.com/open-artifacts-ai/open-artifacts/commit/1b5a70b31f974ab6691fe3d46dbdfa5a3254fc4f))


### Bug Fixes

* **ci:** hosted, setup and redline declare the files they read ([#1413](https://github.com/open-artifacts-ai/open-artifacts/issues/1413)) ([#1434](https://github.com/open-artifacts-ai/open-artifacts/issues/1434)) ([5a8dced](https://github.com/open-artifacts-ai/open-artifacts/commit/5a8dcedc9574ea90289fc22dac6ecbd1829f7117))
* **ci:** landing declares the admin and server files it reads ([#1413](https://github.com/open-artifacts-ai/open-artifacts/issues/1413)) ([#1430](https://github.com/open-artifacts-ai/open-artifacts/issues/1430)) ([78823e2](https://github.com/open-artifacts-ai/open-artifacts/commit/78823e2d843d5eeca5a97f6273e16270182a7de0))
* **redline:** a transport blip never decides the gate ([#1133](https://github.com/open-artifacts-ai/open-artifacts/issues/1133)) ([#1400](https://github.com/open-artifacts-ai/open-artifacts/issues/1400)) ([8447ca1](https://github.com/open-artifacts-ai/open-artifacts/commit/8447ca17c216fc7cbbd7d327eed6fd98fc62d815))
* **redline:** one setup reset can't take down a file ([#1133](https://github.com/open-artifacts-ai/open-artifacts/issues/1133)) ([#1419](https://github.com/open-artifacts-ai/open-artifacts/issues/1419)) ([225bc2d](https://github.com/open-artifacts-ai/open-artifacts/commit/225bc2d42795e3510ca1cbfdf52ea54b713985d9))
* **server:** a session leaving a namespace holds its name there for 1 h (port of open-bus [#451](https://github.com/open-artifacts-ai/open-artifacts/issues/451)) ([#1392](https://github.com/open-artifacts-ai/open-artifacts/issues/1392)) ([c52a9fb](https://github.com/open-artifacts-ai/open-artifacts/commit/c52a9fb4d48ddaaf59f082f163228e61637a6c6c))

## [0.115.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.114.0...v0.115.0) (2026-11-04)


### Features

* **bus:** the /bus page, on the real hub and share notices ([#1300](https://github.com/open-artifacts-ai/open-artifacts/issues/1300)) ([#1379](https://github.com/open-artifacts-ai/open-artifacts/issues/1379)) ([5045db0](https://github.com/open-artifacts-ai/open-artifacts/commit/5045db0360717ac8ecc07be90bafc6f67f6a02a3))
* **ops:** test-member can sign in as admin and write an MCP config outside the repo ([#1288](https://github.com/open-artifacts-ai/open-artifacts/issues/1288)) ([#1385](https://github.com/open-artifacts-ai/open-artifacts/issues/1385)) ([e96540f](https://github.com/open-artifacts-ai/open-artifacts/commit/e96540ff971169032eb301391a1e8d4a23e6a8e8))


### Bug Fixes

* **server:** a move keeps chosen former names reserved; global sends see them (port of open-bus [#451](https://github.com/open-artifacts-ai/open-artifacts/issues/451), [#452](https://github.com/open-artifacts-ai/open-artifacts/issues/452)) ([#1388](https://github.com/open-artifacts-ai/open-artifacts/issues/1388)) ([ee2cded](https://github.com/open-artifacts-ai/open-artifacts/commit/ee2cdedfdb275a7a69ceb9b9a15026e60773a507))
* **skill,agents:** close the retro review of [#1324](https://github.com/open-artifacts-ai/open-artifacts/issues/1324) and [#1334](https://github.com/open-artifacts-ai/open-artifacts/issues/1334) ([#1366](https://github.com/open-artifacts-ai/open-artifacts/issues/1366)) ([8a2ad1d](https://github.com/open-artifacts-ai/open-artifacts/commit/8a2ad1d93667d98615ee0a87acfc3010de2cc5a9))

## [0.114.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.113.0...v0.114.0) (2026-11-04)


### Features

* **server:** role addresses on the bus ([#1296](https://github.com/open-artifacts-ai/open-artifacts/issues/1296)) ([#1357](https://github.com/open-artifacts-ai/open-artifacts/issues/1357)) ([b0c1079](https://github.com/open-artifacts-ai/open-artifacts/commit/b0c10792d3d6a06ba7b4040d46b648041fdd49d1))
* **skill:** links in a page need target=_blank rel=noopener ([#1321](https://github.com/open-artifacts-ai/open-artifacts/issues/1321)) ([#1376](https://github.com/open-artifacts-ai/open-artifacts/issues/1376)) ([b899b8e](https://github.com/open-artifacts-ai/open-artifacts/commit/b899b8e4331a4c1b2b47281a37019bc20c648d7e))


### Bug Fixes

* **bus:** a Claude reply reaches only the agent that wrote, within the mail TTL ([#1370](https://github.com/open-artifacts-ai/open-artifacts/issues/1370)) ([f41dc7d](https://github.com/open-artifacts-ai/open-artifacts/commit/f41dc7db591209966cf119b89fd3ed6360b10524))
* **ci:** select the admin audit-actions suite when the packages it scans change ([#1353](https://github.com/open-artifacts-ai/open-artifacts/issues/1353)) ([#1368](https://github.com/open-artifacts-ai/open-artifacts/issues/1368)) ([9d4dc02](https://github.com/open-artifacts-ai/open-artifacts/commit/9d4dc02e479034592036711ef0e7d4630a4e8abc))
* **ops:** test-member parses the run's output, not its echoed script ([#1288](https://github.com/open-artifacts-ai/open-artifacts/issues/1288)) ([#1360](https://github.com/open-artifacts-ai/open-artifacts/issues/1360)) ([9dae5fc](https://github.com/open-artifacts-ai/open-artifacts/commit/9dae5fcf84c96242ebb8d068e5d62de38c0aef83))
* **provisioning:** an upgrade can't run an install ahead of the platform ([#1176](https://github.com/open-artifacts-ai/open-artifacts/issues/1176)) ([#1382](https://github.com/open-artifacts-ai/open-artifacts/issues/1382)) ([82421c2](https://github.com/open-artifacts-ai/open-artifacts/commit/82421c2f7b4ca8fd50066a39907ebc19ef2036d6))
* **provision:** rollback refuses when the install's schema is ahead of the target ([#1106](https://github.com/open-artifacts-ai/open-artifacts/issues/1106)) ([#1369](https://github.com/open-artifacts-ai/open-artifacts/issues/1369)) ([4eadb5e](https://github.com/open-artifacts-ai/open-artifacts/commit/4eadb5ef47fe6f8af560c1a3ff47921691a8ab9c))
* **provision:** verify_clean retries Cloudflare read lag before prod_dirty ([#1352](https://github.com/open-artifacts-ai/open-artifacts/issues/1352)) ([#1353](https://github.com/open-artifacts-ai/open-artifacts/issues/1353)) ([68e26ef](https://github.com/open-artifacts-ai/open-artifacts/commit/68e26efe71ffe2933d370cd2a2dd01c2b25268f1))
* **server:** close BusHub rename holes (port of open-bus [#446](https://github.com/open-artifacts-ai/open-artifacts/issues/446)) ([#1375](https://github.com/open-artifacts-ai/open-artifacts/issues/1375)) ([25c1661](https://github.com/open-artifacts-ai/open-artifacts/commit/25c16610ed29d45c5c4aa75d9ec0eff6096543b4))

## [0.113.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.112.0...v0.113.0) (2026-11-04)


### Features

* **server:** close BusHub agents of a machine offline for over 24 h (port of open-bus [#442](https://github.com/open-artifacts-ai/open-artifacts/issues/442)) ([#1350](https://github.com/open-artifacts-ai/open-artifacts/issues/1350)) ([41ee900](https://github.com/open-artifacts-ai/open-artifacts/commit/41ee900dc78025a5befd3539ba3643bd838dd635))

## [0.112.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.111.0...v0.112.0) (2026-11-04)


### Features

* **ci:** automatic prod release chain, off until reviewed ([#1343](https://github.com/open-artifacts-ai/open-artifacts/issues/1343)) ([#1347](https://github.com/open-artifacts-ai/open-artifacts/issues/1347)) ([bb4ad76](https://github.com/open-artifacts-ai/open-artifacts/commit/bb4ad763e91b48d3c8585aa53c2436590466afcd))
* **server:** BusHub renames, former names and name_kind (OpenBus R393b, [#1325](https://github.com/open-artifacts-ai/open-artifacts/issues/1325)) ([#1337](https://github.com/open-artifacts-ai/open-artifacts/issues/1337)) ([5693bae](https://github.com/open-artifacts-ai/open-artifacts/commit/5693bae221f98da57eed6b8d0f591748a22fbe16))

## [0.111.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.110.0...v0.111.0) (2026-11-04)


### Features

* **admin:** Test hooks checkbox on staging Create install ([#1339](https://github.com/open-artifacts-ai/open-artifacts/issues/1339)) ([9fe041c](https://github.com/open-artifacts-ai/open-artifacts/commit/9fe041c044457416b2fb860ef840862f5e55c745))
* **admin:** Test hooks checkbox on staging Create install ([#1339](https://github.com/open-artifacts-ai/open-artifacts/issues/1339)) ([#1341](https://github.com/open-artifacts-ai/open-artifacts/issues/1341)) ([9fe041c](https://github.com/open-artifacts-ai/open-artifacts/commit/9fe041c044457416b2fb860ef840862f5e55c745))
* **bus-protocol:** rename frames, former names and name_kind (OpenBus R393a, [#1325](https://github.com/open-artifacts-ai/open-artifacts/issues/1325)) ([#1335](https://github.com/open-artifacts-ai/open-artifacts/issues/1335)) ([c0f2d2f](https://github.com/open-artifacts-ai/open-artifacts/commit/c0f2d2f9a370f83939f77d5f897838992b4349ad))


### Bug Fixes

* **bus:** stale Claude return sockets reply by bus name (open-bus [#426](https://github.com/open-artifacts-ai/open-artifacts/issues/426)) ([#1323](https://github.com/open-artifacts-ai/open-artifacts/issues/1323)) ([181074a](https://github.com/open-artifacts-ai/open-artifacts/commit/181074a7e2dfeea5d7ba6ac07190e4b27f51aa2c))
* **bus:** the approval link never carries the code (RFC 8628 5.4) ([#1291](https://github.com/open-artifacts-ai/open-artifacts/issues/1291)) ([#1319](https://github.com/open-artifacts-ai/open-artifacts/issues/1319)) ([40b68a7](https://github.com/open-artifacts-ai/open-artifacts/commit/40b68a7d12f9dbb2270e7aacd5451e637974fd3c))

## [0.110.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.109.0...v0.110.0) (2026-11-04)


### Features

* **skill:** teach multi-agent collaboration habits ([#1321](https://github.com/open-artifacts-ai/open-artifacts/issues/1321)) ([#1324](https://github.com/open-artifacts-ai/open-artifacts/issues/1324)) ([1653c79](https://github.com/open-artifacts-ai/open-artifacts/commit/1653c793a1d18c6f9181440c9f4e1fbe2590481d))

## [0.109.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.108.0...v0.109.0) (2026-11-04)


### Features

* **bus:** BusHub, machine tokens, device flow and /bus/connect ([#1291](https://github.com/open-artifacts-ai/open-artifacts/issues/1291) part B) ([#1314](https://github.com/open-artifacts-ai/open-artifacts/issues/1314)) ([3b927ac](https://github.com/open-artifacts-ai/open-artifacts/commit/3b927ac40f5bfd9ba8237981d5e4e29dd506fb91))
* **server:** changed notices reach every follower, the publisher included ([#1292](https://github.com/open-artifacts-ai/open-artifacts/issues/1292)) ([#1331](https://github.com/open-artifacts-ai/open-artifacts/issues/1331)) ([f0e887e](https://github.com/open-artifacts-ai/open-artifacts/commit/f0e887ee9d6d91d96c75782632390cda15ded98d))


### Bug Fixes

* **ci:** retry Cloudflare read lag in the platform tag check ([#1327](https://github.com/open-artifacts-ai/open-artifacts/issues/1327)) ([#1329](https://github.com/open-artifacts-ai/open-artifacts/issues/1329)) ([77b5265](https://github.com/open-artifacts-ai/open-artifacts/commit/77b5265436f49ec062b532715554a1c2e3f02427))

## [0.108.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.107.0...v0.108.0) (2026-11-04)


### Features

* **bus:** the OpenBus local client under packages/bus-*, on one instance ([#1291](https://github.com/open-artifacts-ai/open-artifacts/issues/1291)) ([#1307](https://github.com/open-artifacts-ai/open-artifacts/issues/1307)) ([4d83883](https://github.com/open-artifacts-ai/open-artifacts/commit/4d8388396090e9b9112ab07af6cfc8d95495bed2))

## [0.107.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.106.0...v0.107.0) (2026-11-04)


### Features

* **bus:** @oa/bus-protocol, the bus wire protocol for the instance ([#1291](https://github.com/open-artifacts-ai/open-artifacts/issues/1291)) ([#1304](https://github.com/open-artifacts-ai/open-artifacts/issues/1304)) ([156152f](https://github.com/open-artifacts-ai/open-artifacts/commit/156152ffed2046e8f499552b1b5d49d2a366507e))
* **provisioning:** agents sign in to rl-agents as a member, through OIDC (test-member scope) ([#1288](https://github.com/open-artifacts-ai/open-artifacts/issues/1288)) ([bb6309e](https://github.com/open-artifacts-ai/open-artifacts/commit/bb6309e75597b0ef6d7cdd1571721bce0928ad47))

## [0.106.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.105.0...v0.106.0) (2026-11-03)


### Features

* **members:** erase a removed person, from the Removed list ([#1222](https://github.com/open-artifacts-ai/open-artifacts/issues/1222)) ([#1274](https://github.com/open-artifacts-ai/open-artifacts/issues/1274)) ([eb586ca](https://github.com/open-artifacts-ai/open-artifacts/commit/eb586ca325a0e2f3a7ac65ff61aac0228aac955b))
* **members:** warn when Workspace can add a removed person back ([#1146](https://github.com/open-artifacts-ai/open-artifacts/issues/1146)) ([#1275](https://github.com/open-artifacts-ai/open-artifacts/issues/1275)) ([2b0fcea](https://github.com/open-artifacts-ai/open-artifacts/commit/2b0fcea742e05adb4ad1b24560e59e7161103843))
* **server:** warn before a removal sync can undo, audit sync re-admission ([#1146](https://github.com/open-artifacts-ai/open-artifacts/issues/1146)) ([#1241](https://github.com/open-artifacts-ai/open-artifacts/issues/1241)) ([ae8865f](https://github.com/open-artifacts-ai/open-artifacts/commit/ae8865ff1212dc3ad67d333fb9a5b869302dd545))

## [0.105.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.104.1...v0.105.0) (2026-11-03)


### Features

* **admin:** Audit labels the provisioner's step rows and counted refusals ([#1136](https://github.com/open-artifacts-ai/open-artifacts/issues/1136)) ([#1248](https://github.com/open-artifacts-ai/open-artifacts/issues/1248)) ([e942e41](https://github.com/open-artifacts-ai/open-artifacts/commit/e942e41bfad5270326b449076a61617d6b62b0ef))

## [0.104.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.104.0...v0.104.1) (2026-11-03)


### Bug Fixes

* **directory:** every time says its day, so an old failure can't read as today's ([#1189](https://github.com/open-artifacts-ai/open-artifacts/issues/1189)) ([#1238](https://github.com/open-artifacts-ai/open-artifacts/issues/1238)) ([2c63e8d](https://github.com/open-artifacts-ai/open-artifacts/commit/2c63e8d679faf4d181d2f8e7996275b1ddbe90af))

## [0.104.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.103.0...v0.104.0) (2026-11-03)


### Features

* **server:** an admin can erase a removed person ([#1204](https://github.com/open-artifacts-ai/open-artifacts/issues/1204)) ([#1221](https://github.com/open-artifacts-ai/open-artifacts/issues/1221)) ([27191ff](https://github.com/open-artifacts-ai/open-artifacts/commit/27191ffda6a3163dd919761961d51a078324b1c8))


### Bug Fixes

* **deploy:** provisioning's read-back expects CF_VERSION_METADATA ([#1176](https://github.com/open-artifacts-ai/open-artifacts/issues/1176)) ([#1227](https://github.com/open-artifacts-ai/open-artifacts/issues/1227)) ([519fc7a](https://github.com/open-artifacts-ai/open-artifacts/commit/519fc7a5b0a5c1762dc71e31f62fd94900cd1b69))

## [0.103.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.102.1...v0.103.0) (2026-11-03)


### Features

* **dashboard:** Transfer all to me opens the Transfer dialog ([#1125](https://github.com/open-artifacts-ai/open-artifacts/issues/1125)) ([#1184](https://github.com/open-artifacts-ai/open-artifacts/issues/1184)) ([9743673](https://github.com/open-artifacts-ai/open-artifacts/commit/9743673da8fb4955b61494a610438a0d2cd1f0c1))
* **provisioning:** a create or upgrade defaults to the platform's own release ([#1137](https://github.com/open-artifacts-ai/open-artifacts/issues/1137)) ([#1176](https://github.com/open-artifacts-ai/open-artifacts/issues/1176)) ([1b6b43f](https://github.com/open-artifacts-ai/open-artifacts/commit/1b6b43fdec37668565e829d5fd6d30b16ac826d1))
* **scheduler:** directory sync skips suspended installs ([#1155](https://github.com/open-artifacts-ai/open-artifacts/issues/1155)) ([#1209](https://github.com/open-artifacts-ai/open-artifacts/issues/1209)) ([4696330](https://github.com/open-artifacts-ai/open-artifacts/commit/46963305025bbc2c7f072a8a7a3153880b3de5c5))


### Bug Fixes

* **provision:** a failed upgrade never reverts; it stays forward and halts ([#1106](https://github.com/open-artifacts-ai/open-artifacts/issues/1106)) ([#1211](https://github.com/open-artifacts-ai/open-artifacts/issues/1211)) ([264e877](https://github.com/open-artifacts-ai/open-artifacts/commit/264e877c579d4c95c96f7445c092a2c9606994e1))
* **server:** suspending an install closes its open sockets ([#1193](https://github.com/open-artifacts-ai/open-artifacts/issues/1193)) ([a5e80b4](https://github.com/open-artifacts-ai/open-artifacts/commit/a5e80b41fb3860a8ad650ddd1a9caaedfa485e24))

## [0.102.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.102.0...v0.102.1) (2026-11-03)


### Bug Fixes

* **spaces:** Move shows Personal as not allowed; remove asks first; frozen sync says so ([#1190](https://github.com/open-artifacts-ai/open-artifacts/issues/1190)) ([#1199](https://github.com/open-artifacts-ai/open-artifacts/issues/1199)) ([d488772](https://github.com/open-artifacts-ai/open-artifacts/commit/d488772babe0526fd0a2ca3281d45b919905a7e4))

## [0.102.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.101.1...v0.102.0) (2026-11-03)


### Features

* **provisioning:** OAuth store jobs, kv to dual to copy to d1, admin MCP only ([#1008](https://github.com/open-artifacts-ai/open-artifacts/issues/1008)) ([#1171](https://github.com/open-artifacts-ai/open-artifacts/issues/1171)) ([0a14aa5](https://github.com/open-artifacts-ai/open-artifacts/commit/0a14aa5e23fc60f6f713eb3a9aea11e3837e9a69))

## [0.101.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.101.0...v0.101.1) (2026-11-03)


### Bug Fixes

* **dashboard:** focus returns after an agent label edit; docs give -s user ([#1114](https://github.com/open-artifacts-ai/open-artifacts/issues/1114)) ([#1180](https://github.com/open-artifacts-ai/open-artifacts/issues/1180)) ([6df0b84](https://github.com/open-artifacts-ai/open-artifacts/commit/6df0b845889e5eed87d1efc16e6a030489afde30))
* **server:** retry a transient D1 or KV read with bounded backoff ([#1174](https://github.com/open-artifacts-ai/open-artifacts/issues/1174)) ([dd8919e](https://github.com/open-artifacts-ai/open-artifacts/commit/dd8919e0e1df9f184324f99a380002a913af52d2))
* **shares:** a member who can only view isn't shown as an editor ([#1119](https://github.com/open-artifacts-ai/open-artifacts/issues/1119)) ([#1181](https://github.com/open-artifacts-ai/open-artifacts/issues/1181)) ([b45219e](https://github.com/open-artifacts-ai/open-artifacts/commit/b45219e95501d06862b0ded87d10220c3dd247b8))

## [0.101.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.100.0...v0.101.0) (2026-11-03)


### Features

* **dashboard:** Disconnect says what changes, option A ([#939](https://github.com/open-artifacts-ai/open-artifacts/issues/939)) ([#1173](https://github.com/open-artifacts-ai/open-artifacts/issues/1173)) ([2c0732b](https://github.com/open-artifacts-ai/open-artifacts/commit/2c0732b2cf01b642214f741d9289c05df4bab1c2))
* **dashboard:** guest-share notices: per member, and the owner's summary with Transfer (parity 2) ([#833](https://github.com/open-artifacts-ai/open-artifacts/issues/833)) ([9c0d997](https://github.com/open-artifacts-ai/open-artifacts/commit/9c0d9975581d8b36854801c99216dc4f44171569))
* **provision:** audit an install's real binding ids, stage 1 ([#1137](https://github.com/open-artifacts-ai/open-artifacts/issues/1137)) ([#1164](https://github.com/open-artifacts-ai/open-artifacts/issues/1164)) ([a5a1c63](https://github.com/open-artifacts-ai/open-artifacts/commit/a5a1c63c0dc08c6530c75f6445779264ea6f5435))
* **provision:** hold a migration that can lose data, on the hosted path ([#1137](https://github.com/open-artifacts-ai/open-artifacts/issues/1137)) ([#1165](https://github.com/open-artifacts-ai/open-artifacts/issues/1165)) ([b6743d0](https://github.com/open-artifacts-ai/open-artifacts/commit/b6743d07b72fb1603de9c4bd1b17179aaaf6e031))


### Bug Fixes

* **dashboard:** a guest who already left isn't told they lose access ([#1169](https://github.com/open-artifacts-ai/open-artifacts/issues/1169)) ([#1172](https://github.com/open-artifacts-ai/open-artifacts/issues/1172)) ([47a6a4f](https://github.com/open-artifacts-ai/open-artifacts/commit/47a6a4fb4d7b95d3ad018edd6c7098bef24cc92d))
* **server:** a Cloudflare storage failure answers a retryable 503, not internal ([#1159](https://github.com/open-artifacts-ai/open-artifacts/issues/1159)) ([15ed6fe](https://github.com/open-artifacts-ai/open-artifacts/commit/15ed6fe1cbfe11a5fd433a3cbffedd21574bba27))
* **server:** a sync revive never takes the owner's address ([#1170](https://github.com/open-artifacts-ai/open-artifacts/issues/1170)) ([0292846](https://github.com/open-artifacts-ai/open-artifacts/commit/029284698dea64558bb9518bce61cd083b8b6fb2))
* **server:** migration 0021's backfill uses a temporary index ([#1175](https://github.com/open-artifacts-ai/open-artifacts/issues/1175)) ([c1274ee](https://github.com/open-artifacts-ai/open-artifacts/commit/c1274ee8786a7b2885e040abb7b8f7ccc6c9191f))

## [0.100.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.99.1...v0.100.0) (2026-11-03)


### Features

* **dashboard:** parity 1 UI: Departed everywhere, Transfer all to me, Restore ([#828](https://github.com/open-artifacts-ai/open-artifacts/issues/828)) ([a477a87](https://github.com/open-artifacts-ai/open-artifacts/commit/a477a871bc077fba07e7d5cf086483e73d795010))
* **server:** soft member removal, Departed and Restore (parity 1) ([#829](https://github.com/open-artifacts-ai/open-artifacts/issues/829)) ([f1d76df](https://github.com/open-artifacts-ai/open-artifacts/commit/f1d76dfa73c19e49a4566df3b36c6930ade589ef))

## [0.99.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.99.0...v0.99.1) (2026-11-02)


### Bug Fixes

* **members:** a directory-deleted member's placeholder can't fail a whole list ([#1148](https://github.com/open-artifacts-ai/open-artifacts/issues/1148)) ([2c986c8](https://github.com/open-artifacts-ai/open-artifacts/commit/2c986c816340bc10241b7ea7cf490016f589cee0))

## [0.99.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.98.0...v0.99.0) (2026-11-02)


### Features

* **admin:** Create works for the staging test admin as a locked test install ([#1108](https://github.com/open-artifacts-ai/open-artifacts/issues/1108)) ([#1138](https://github.com/open-artifacts-ai/open-artifacts/issues/1138)) ([8f2b3ae](https://github.com/open-artifacts-ai/open-artifacts/commit/8f2b3ae6297d5ddee20695d102457b24afec5a9a))
* **provisioning:** create takes auth.domainCodes, for domain sign-in codes ([#1088](https://github.com/open-artifacts-ai/open-artifacts/issues/1088)) ([#1120](https://github.com/open-artifacts-ai/open-artifacts/issues/1120)) ([a1ce230](https://github.com/open-artifacts-ai/open-artifacts/commit/a1ce2300179e70ed4f61022e187071387f2dd8b2))
* **server:** guests view-only everywhere (parity 2) ([#831](https://github.com/open-artifacts-ai/open-artifacts/issues/831)) ([f4432b1](https://github.com/open-artifacts-ai/open-artifacts/commit/f4432b1f06b3998a85731ee184e1f365c9323b9e))


### Bug Fixes

* **admin:** the Audit page shows what's really logged ([#1117](https://github.com/open-artifacts-ai/open-artifacts/issues/1117)) ([#1139](https://github.com/open-artifacts-ai/open-artifacts/issues/1139)) ([e3d2be9](https://github.com/open-artifacts-ai/open-artifacts/commit/e3d2be98a0b1b14ec21a011160c73cd3b152909c))

## [0.98.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.97.0...v0.98.0) (2026-11-02)


### Features

* **instance:** "Sign-in needs attention." for sign-in problems (parity 3) ([#836](https://github.com/open-artifacts-ai/open-artifacts/issues/836)) ([f7b82bc](https://github.com/open-artifacts-ai/open-artifacts/commit/f7b82bcac0c87cc255c3559ae2932610af2c3102))
* **scheduler:** every install follows the platform's release, canary first, with a soak and a durable halt ([#955](https://github.com/open-artifacts-ai/open-artifacts/issues/955)) ([#1110](https://github.com/open-artifacts-ai/open-artifacts/issues/1110)) ([5533fa4](https://github.com/open-artifacts-ai/open-artifacts/commit/5533fa4efadd7955a79a3194784e16fbb5a38710))
* **server:** Turnstile warning, sync on connect, recovery cron (parity 3) ([#835](https://github.com/open-artifacts-ai/open-artifacts/issues/835)) ([00e3a04](https://github.com/open-artifacts-ai/open-artifacts/commit/00e3a04b7d644d89488678f0daad217a7be33256))


### Bug Fixes

* **server:** self-hosts log the app's lines but not every request ([#843](https://github.com/open-artifacts-ai/open-artifacts/issues/843)) ([19b0932](https://github.com/open-artifacts-ai/open-artifacts/commit/19b0932b6b790f8215b19d811ffa4fd1d397df26))
* sweep fixes from the [#1052](https://github.com/open-artifacts-ai/open-artifacts/issues/1052) audit, and [#853](https://github.com/open-artifacts-ai/open-artifacts/issues/853)'s review follow-ups ([#1097](https://github.com/open-artifacts-ai/open-artifacts/issues/1097)) ([#1128](https://github.com/open-artifacts-ai/open-artifacts/issues/1128)) ([453d993](https://github.com/open-artifacts-ai/open-artifacts/commit/453d993adc851a4abc0b160b4422b7c55bdd07bd))

## [0.97.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.96.0...v0.97.0) (2026-11-02)


### Features

* filter the library by the connection that published ([#589](https://github.com/open-artifacts-ai/open-artifacts/issues/589)) ([#853](https://github.com/open-artifacts-ai/open-artifacts/issues/853)) ([3518861](https://github.com/open-artifacts-ai/open-artifacts/commit/3518861ab4ac0df313c137a0e559904a854bc756))

## [0.96.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.95.0...v0.96.0) (2026-11-02)


### Features

* **dashboard:** "Set up with an agent" card on Agents and the first-run screen ([#871](https://github.com/open-artifacts-ai/open-artifacts/issues/871)) ([4b70a3a](https://github.com/open-artifacts-ai/open-artifacts/commit/4b70a3ae6eb5c8f2fe0350079fcb7b91528a06da))
* **server:** per-instance /llms.txt setup guide for any AI agent ([4768eb2](https://github.com/open-artifacts-ai/open-artifacts/commit/4768eb243bac8541eed50feeebeaf1e9ab7e2186))


### Bug Fixes

* an agent's token label is the owner's private note; others see "&lt;owner&gt;'s agent" ([#851](https://github.com/open-artifacts-ai/open-artifacts/issues/851)) ([8900591](https://github.com/open-artifacts-ai/open-artifacts/commit/8900591a8bdb1588e14d907e9afee96e842b0e65))

## [0.95.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.94.0...v0.95.0) (2026-11-02)


### Features

* **admin:** hide what the session can't do, from the shared authz table ([#1074](https://github.com/open-artifacts-ai/open-artifacts/issues/1074)) ([#1091](https://github.com/open-artifacts-ai/open-artifacts/issues/1091)) ([c6b7477](https://github.com/open-artifacts-ai/open-artifacts/commit/c6b7477f36a143872f8a8a8ece52c1ad684dab61))

## [0.94.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.93.0...v0.94.0) (2026-11-02)


### Features

* **dashboard:** snooze a held directory sweep ([#412](https://github.com/open-artifacts-ai/open-artifacts/issues/412)) ([#855](https://github.com/open-artifacts-ai/open-artifacts/issues/855)) ([0527344](https://github.com/open-artifacts-ai/open-artifacts/commit/05273445cb5d2cadd14da62038db585169399136))
* **provisioning:** staging test admin for agents, a CI-minted sealed 1 h session ([#1053](https://github.com/open-artifacts-ai/open-artifacts/issues/1053)) ([#1073](https://github.com/open-artifacts-ai/open-artifacts/issues/1073)) ([11bc806](https://github.com/open-artifacts-ai/open-artifacts/commit/11bc806e724da9beeb1965696beef35c6cbf69d7))

## [0.93.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.92.0...v0.93.0) (2026-11-02)


### Features

* **admin:** search says it matches slug, id, host or email; the mock matches as R2 does ([#1033](https://github.com/open-artifacts-ai/open-artifacts/issues/1033)) ([#1068](https://github.com/open-artifacts-ai/open-artifacts/issues/1068)) ([74f3558](https://github.com/open-artifacts-ai/open-artifacts/commit/74f35583a260404f9d4d830606cd6f652f05970f))
* **server:** POST /__oa/oauth-store/copy for the OAuth KV -&gt; D1 copy job ([#1008](https://github.com/open-artifacts-ai/open-artifacts/issues/1008)) ([#1013](https://github.com/open-artifacts-ai/open-artifacts/issues/1013)) ([4d932e4](https://github.com/open-artifacts-ai/open-artifacts/commit/4d932e4d322786c2d3f99385946eb7415ca07c3f))

## [0.92.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.91.2...v0.92.0) (2026-11-02)


### Features

* **oauth:** D1-backed, KV-shaped OAuth store, per-install OAUTH_STORE (kv | dual | d1) ([#826](https://github.com/open-artifacts-ai/open-artifacts/issues/826)) ([cc06054](https://github.com/open-artifacts-ai/open-artifacts/commit/cc06054fc64ad9b166114cfd9086bde9de0b4ca3))
* **provisioning:** R2 q matches the install id, stored hosts and, for pii callers, the owner email ([#1033](https://github.com/open-artifacts-ai/open-artifacts/issues/1033)) ([#1034](https://github.com/open-artifacts-ai/open-artifacts/issues/1034)) ([288dea7](https://github.com/open-artifacts-ai/open-artifacts/commit/288dea7648fe8dbb969c48b8a6398cb05dbe95b4))

## [0.91.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.91.1...v0.91.2) (2026-11-01)


### Tests

* **redline:** P25 live-cookie check, P29 fixed reasons, P32 R3 deleted, P34 IP window, T19 unpinned; verify_clean reason audited ([#1060](https://github.com/open-artifacts-ai/open-artifacts/issues/1060)) ([#1062](https://github.com/open-artifacts-ai/open-artifacts/issues/1062)) ([d8ecba6](https://github.com/open-artifacts-ai/open-artifacts/commit/d8ecba68ea15399b3142dbfc4176835dcd49da09))

## [0.91.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.91.0...v0.91.1) (2026-11-01)


### Documentation

* **ops:** how to force a release when only non-releasable commits landed ([#1057](https://github.com/open-artifacts-ai/open-artifacts/issues/1057)) ([2ed0900](https://github.com/open-artifacts-ai/open-artifacts/commit/2ed090084ceae25ccc9e871be78153b0de778406))

## [0.91.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.90.3...v0.91.0) (2026-11-01)


### Features

* **admin:** admin panel matches the approved layout A; status tiles filter the list ([#1042](https://github.com/open-artifacts-ai/open-artifacts/issues/1042)) ([269a39e](https://github.com/open-artifacts-ai/open-artifacts/commit/269a39e9e9af222029595e88a041afc4534e4593))
* **ci:** one version: all platform targets by default, tagged deploys, red-line refuses stale Workers ([#1040](https://github.com/open-artifacts-ai/open-artifacts/issues/1040) part A) ([#1050](https://github.com/open-artifacts-ai/open-artifacts/issues/1050)) ([887bc21](https://github.com/open-artifacts-ai/open-artifacts/commit/887bc21a12f44f5f73dc17bde0fdf63cd3ca9698))
* **ci:** prod-inspect, a read-only workflow for prod's platform D1 schema ([#1055](https://github.com/open-artifacts-ai/open-artifacts/issues/1055)) ([3a1d53c](https://github.com/open-artifacts-ai/open-artifacts/commit/3a1d53cc839aa02c6d20ac9a798451ccbc2c5da2))


### Bug Fixes

* **inventory:** a verified caller gets 503 schema_missing while the platform schema is absent ([#1041](https://github.com/open-artifacts-ai/open-artifacts/issues/1041)) ([#1043](https://github.com/open-artifacts-ai/open-artifacts/issues/1043)) ([61a2c7f](https://github.com/open-artifacts-ai/open-artifacts/commit/61a2c7f2274a99d7195c3bc8c36ad81a292090ab))
* **redline:** prod-clean guard is pre-prod n/a only on NXDOMAIN admin plus 503 schema_missing ([#1049](https://github.com/open-artifacts-ai/open-artifacts/issues/1049)) ([cde98e6](https://github.com/open-artifacts-ai/open-artifacts/commit/cde98e646f93c7394b8e3019bd874a6391327e17))

## [0.90.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.90.2...v0.90.3) (2026-11-01)


### Bug Fixes

* **admin:** search params stay strings, so /no-access shows the account id ([#1027](https://github.com/open-artifacts-ai/open-artifacts/issues/1027)) ([2d4a2b3](https://github.com/open-artifacts-ai/open-artifacts/commit/2d4a2b310d62302e38dd0fd8f83d32fb572afcbe))
* **provisioner:** one-version release check for create and upgrade; list reads 8 at once ([#1029](https://github.com/open-artifacts-ai/open-artifacts/issues/1029)) ([#1031](https://github.com/open-artifacts-ai/open-artifacts/issues/1031)) ([8fd2b65](https://github.com/open-artifacts-ai/open-artifacts/commit/8fd2b65697da7068a75b9dac9ae92627adb7503d))

## [0.90.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.90.1...v0.90.2) (2026-11-01)


### Bug Fixes

* **provisioning:** identity refusals go to /no-access, which shows the verified account id ([#1024](https://github.com/open-artifacts-ai/open-artifacts/issues/1024)) ([#1025](https://github.com/open-artifacts-ai/open-artifacts/issues/1025)) ([b5178bd](https://github.com/open-artifacts-ai/open-artifacts/commit/b5178bde290ae2cb1221e22cd41574147cf922d6))
* **redline:** probes match the product and the amended design; pre-prod gate rule ([#1012](https://github.com/open-artifacts-ai/open-artifacts/issues/1012)) ([#1021](https://github.com/open-artifacts-ai/open-artifacts/issues/1021)) ([322571e](https://github.com/open-artifacts-ai/open-artifacts/commit/322571e7bb9fa09b42eabbe9cf230a818d5a4525))
* **staging:** SIGNUPS_ENABLED=test-users on staging, as designed; prod stays false ([#1012](https://github.com/open-artifacts-ai/open-artifacts/issues/1012)) ([#1022](https://github.com/open-artifacts-ai/open-artifacts/issues/1022)) ([0e6134f](https://github.com/open-artifacts-ai/open-artifacts/commit/0e6134fb78bb8e26ce38d50a91ce20833efcd02f))

## [0.90.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.90.0...v0.90.1) (2026-11-01)


### Bug Fixes

* **inventory:** every auth failure is the unknown-route 404, never a 401 ([#1016](https://github.com/open-artifacts-ai/open-artifacts/issues/1016)) ([#1019](https://github.com/open-artifacts-ai/open-artifacts/issues/1019)) ([17974e8](https://github.com/open-artifacts-ai/open-artifacts/commit/17974e834fdf92d8ec6aecf5357f6788f14d10c0))
* **redline:** R26 creds go where the suite reads them; an unresolved prod host is not live ([#1012](https://github.com/open-artifacts-ai/open-artifacts/issues/1012)) ([#1018](https://github.com/open-artifacts-ai/open-artifacts/issues/1018)) ([35c5c93](https://github.com/open-artifacts-ai/open-artifacts/commit/35c5c93b93c34c45e056c1e3ce172b3fd826a99c))

## [0.90.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.89.2...v0.90.0) (2026-11-01)


### Features

* **provisioning:** the admin allowlist is a deploy Environment secret, put by CI ([#1007](https://github.com/open-artifacts-ai/open-artifacts/issues/1007)) ([#1010](https://github.com/open-artifacts-ai/open-artifacts/issues/1010)) ([36fd655](https://github.com/open-artifacts-ai/open-artifacts/commit/36fd655906d121b412b71bc4d358595aabdd0b39))

## [0.89.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.89.1...v0.89.2) (2026-11-01)


### Bug Fixes

* **provisioner:** wait until the rotated test hook key is live before using it ([#1002](https://github.com/open-artifacts-ai/open-artifacts/issues/1002)) ([#1005](https://github.com/open-artifacts-ai/open-artifacts/issues/1005)) ([97678c8](https://github.com/open-artifacts-ai/open-artifacts/commit/97678c8061ead9e81e20b5e6307022ec90a926ec))

## [0.89.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.89.0...v0.89.1) (2026-11-01)


### Bug Fixes

* **platform-db:** check the live schema against the applied files before a run ([#998](https://github.com/open-artifacts-ai/open-artifacts/issues/998)) ([#999](https://github.com/open-artifacts-ai/open-artifacts/issues/999)) ([a14bbbe](https://github.com/open-artifacts-ai/open-artifacts/commit/a14bbbe13c7d2bc05ee417276dc69d16560c3d54))

## [0.89.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.88.3...v0.89.0) (2026-11-01)


### Features

* **provisioner:** record a failed job's fail point, HTTP status and hook refusal ([#995](https://github.com/open-artifacts-ai/open-artifacts/issues/995)) ([#996](https://github.com/open-artifacts-ai/open-artifacts/issues/996)) ([704560d](https://github.com/open-artifacts-ai/open-artifacts/commit/704560d0c6d38f1d65b6afef6cf7cac2488cb169))

## [0.88.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.88.2...v0.88.3) (2026-11-01)


### Bug Fixes

* **provisioner:** redline_creds accepts rl-a's and rl-b's stored TEST_DOMAIN ([#991](https://github.com/open-artifacts-ai/open-artifacts/issues/991)) ([18833dc](https://github.com/open-artifacts-ai/open-artifacts/commit/18833dc96e431f438d74f23801e3adf30aaf40fc))

## [0.88.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.88.1...v0.88.2) (2026-11-01)


### Bug Fixes

* **ops:** the staging inventory deploy deletes the retired INVENTORY_KEY ([#987](https://github.com/open-artifacts-ai/open-artifacts/issues/987)) ([11d2262](https://github.com/open-artifacts-ai/open-artifacts/commit/11d22622c2c772f161b3b9bea4490b4e771f98b8))

## [0.88.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.88.0...v0.88.1) (2026-11-01)


### Bug Fixes

* **inventory:** depend on wrangler so the CI inventory target can deploy ([#984](https://github.com/open-artifacts-ai/open-artifacts/issues/984)) ([4ff0821](https://github.com/open-artifacts-ai/open-artifacts/commit/4ff0821715720f096f972625924ab21e9d0f9f39))

## [0.88.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.87.0...v0.88.0) (2026-11-01)


### Features

* **redline:** W12 provisioning probes and OIDC for the Provisioning API ([#919](https://github.com/open-artifacts-ai/open-artifacts/issues/919)) ([52dc717](https://github.com/open-artifacts-ai/open-artifacts/commit/52dc71733eae209c5aa7f065e4dae0191d8786fd))


### Bug Fixes

* **redline:** staged version checks R3's appHost; seal key not extractable ([#981](https://github.com/open-artifacts-ai/open-artifacts/issues/981)) ([c2ef102](https://github.com/open-artifacts-ai/open-artifacts/commit/c2ef1029791d1ecdb60e93f4ff545a4e92f4608a))

## [0.87.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.86.0...v0.87.0) (2026-11-01)


### Features

* **ci:** W9a CI targets for the Provisioning API ([#902](https://github.com/open-artifacts-ai/open-artifacts/issues/902)) ([da1d6e9](https://github.com/open-artifacts-ai/open-artifacts/commit/da1d6e9e487b438ac7c054870905016e777a76c9))
* **inventory:** W8 GitHub OIDC inventory, hourly prod-clean monitor, prod-clean probe fix (on pl/provapi-base) ([#900](https://github.com/open-artifacts-ai/open-artifacts/issues/900)) ([a39e7cf](https://github.com/open-artifacts-ai/open-artifacts/commit/a39e7cf6f123aac3d3e30ce78abf32cabb451509))

## [0.86.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.85.0...v0.86.0) (2026-10-31)


### Features

* **provisioning:** W13b admin MCP: OAuth for the Provisioning API ([#901](https://github.com/open-artifacts-ai/open-artifacts/issues/901)) ([123af04](https://github.com/open-artifacts-ai/open-artifacts/commit/123af04c90be893370fc1a56dda9297b374aeb5e))

## [0.85.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.84.0...v0.85.0) (2026-10-31)


### Features

* **provisioner:** W3 Workflows for the Provisioning API ([#897](https://github.com/open-artifacts-ai/open-artifacts/issues/897)) ([b1b4869](https://github.com/open-artifacts-ai/open-artifacts/commit/b1b4869f565865336347ee084596a5e08d620795))
* **provisioning:** W13a admin MCP: tools for the Provisioning API ([#899](https://github.com/open-artifacts-ai/open-artifacts/issues/899)) ([d97cdfa](https://github.com/open-artifacts-ai/open-artifacts/commit/d97cdfa7a1cf8849c47fba2c63c5815b0dec7fcd))

## [0.84.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.83.0...v0.84.0) (2026-10-31)


### Features

* **provisioning:** W5b API tokens, OIDC, limits for the Provisioning API ([#890](https://github.com/open-artifacts-ai/open-artifacts/issues/890)) ([f091c4f](https://github.com/open-artifacts-ai/open-artifacts/commit/f091c4f115993ea3606a41c28eb338e9007a70bf))


### Bug Fixes

* **hosted:** oa:hosted in hosted-ops CI accepts the one-year deploy token (maxTokenDays 400); laptops stay at 30 ([#922](https://github.com/open-artifacts-ai/open-artifacts/issues/922)) ([654ffab](https://github.com/open-artifacts-ai/open-artifacts/commit/654ffabb3fbf73faca6f34fa68d75051ef14fc2d))

## [0.83.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.82.0...v0.83.0) (2026-10-31)


### Features

* **provisioning:** W5a API sign-in for the Provisioning API ([#891](https://github.com/open-artifacts-ai/open-artifacts/issues/891)) ([ba0f90a](https://github.com/open-artifacts-ai/open-artifacts/commit/ba0f90a380c75ab9c7357fabda730671fd3ca9d5))

## [0.82.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.81.0...v0.82.0) (2026-10-31)


### Features

* **provisioner:** W1 provisioner port for the Provisioning API ([#888](https://github.com/open-artifacts-ai/open-artifacts/issues/888)) ([58bd2a3](https://github.com/open-artifacts-ai/open-artifacts/commit/58bd2a334a2afad8946af418b4b073964fed357d))
* **provisioning:** W4 API core for the Provisioning API ([#893](https://github.com/open-artifacts-ai/open-artifacts/issues/893)) ([2cb9311](https://github.com/open-artifacts-ai/open-artifacts/commit/2cb93116f342f9cd91526236cd40d333e8a23554))
* **provision:** W2 provision create order and lifecycle for the Provisioning API ([#892](https://github.com/open-artifacts-ai/open-artifacts/issues/892)) ([8d9435d](https://github.com/open-artifacts-ai/open-artifacts/commit/8d9435dd67542c3af4daa63563a756b693c0dbd5))
* **shared:** C7 redline mint args carry recipientKey; Workflow rollingBack status ([#916](https://github.com/open-artifacts-ai/open-artifacts/issues/916)) ([b707f7b](https://github.com/open-artifacts-ai/open-artifacts/commit/b707f7b854693b1dacc6dd3ca79cad6dd165fdbd))

## [0.81.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.80.0...v0.81.0) (2026-10-31)


### Features

* **admin:** Agent tokens page and minted dialog in Design's layout A ([#908](https://github.com/open-artifacts-ai/open-artifacts/issues/908)) ([d6172f2](https://github.com/open-artifacts-ai/open-artifacts/commit/d6172f211b66c5db8f8f3aa76bf2ea21277658a3))
* **dispatch:** 503 pages match Design's W11 layout A ([#905](https://github.com/open-artifacts-ai/open-artifacts/issues/905)) ([670e11b](https://github.com/open-artifacts-ai/open-artifacts/commit/670e11be7688f713badab0b663af14c32b735424))
* **scheduler:** W7 provisioning duties: sweep, purge, alerts, dead-man, health, prune ([#894](https://github.com/open-artifacts-ai/open-artifacts/issues/894)) ([2a7c6f1](https://github.com/open-artifacts-ai/open-artifacts/commit/2a7c6f198b717698c8750ea70ce6c47c7267b735))
* **shared,provision:** C6 contract follow-ups (redline revoke, Workflow wrapper) ([#906](https://github.com/open-artifacts-ai/open-artifacts/issues/906)) ([fd4c1d8](https://github.com/open-artifacts-ai/open-artifacts/commit/fd4c1d8d360cbe0b492fc4a1f9aa3885a4099a61))

## [0.80.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.79.0...v0.80.0) (2026-10-31)


### Features

* **admin:** platform admin panel on the Provisioning API (W10, W11 option A) ([#887](https://github.com/open-artifacts-ai/open-artifacts/issues/887)) ([7b77554](https://github.com/open-artifacts-ai/open-artifacts/commit/7b77554c486768cfbec24504fc8d591fcd2d859c))
* **shared,provision:** C5 contract follow-ups for the scheduler ([#896](https://github.com/open-artifacts-ai/open-artifacts/issues/896)) ([23042ec](https://github.com/open-artifacts-ai/open-artifacts/commit/23042eccba79ee8c3e278d24f2950becdc10e86b))

## [0.79.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.78.0...v0.79.0) (2026-10-31)


### Features

* **dispatch:** W6 HOSTS modes, paused and closed 503 pages ([#885](https://github.com/open-artifacts-ai/open-artifacts/issues/885)) ([2520cf5](https://github.com/open-artifacts-ai/open-artifacts/commit/2520cf597736c65d4a412afb17a0aa7bcef78311))
* **platform-db:** provisioning migrations 0006-0008 and ALERT_KEYS (migration, Manager arms) ([#883](https://github.com/open-artifacts-ai/open-artifacts/issues/883)) ([52a7ff3](https://github.com/open-artifacts-ai/open-artifacts/commit/52a7ff397e7b8afc7cdfca54f54ef337ed938d4c))
* **provision:** C3 provision base for the Provisioning API ([#882](https://github.com/open-artifacts-ai/open-artifacts/issues/882)) ([c1175e4](https://github.com/open-artifacts-ai/open-artifacts/commit/c1175e4c39abd311c174e0d3133c377d26f8efb7))
* **provisioning:** C4 API skeleton for the Provisioning API ([#886](https://github.com/open-artifacts-ai/open-artifacts/issues/886)) ([987bae1](https://github.com/open-artifacts-ai/open-artifacts/commit/987bae1494666288bee0dfc343faa089f8d0962e))


### Bug Fixes

* **dashboard:** an expiring "Updated to vN" note never clears a newer one ([#898](https://github.com/open-artifacts-ai/open-artifacts/issues/898)) ([c600109](https://github.com/open-artifacts-ai/open-artifacts/commit/c6001092ea68a091751f45c1700c7916e10dbedb))

## [0.78.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.77.1...v0.78.0) (2026-10-31)


### Features

* **shared:** Provisioning API contract, @oa/shared/provisioning (C1) ([#884](https://github.com/open-artifacts-ai/open-artifacts/issues/884)) ([00c1924](https://github.com/open-artifacts-ai/open-artifacts/commit/00c1924f9fcd5c326a31c6ed078008b536c9ee6a))

## [0.77.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.77.0...v0.77.1) (2026-10-30)


### Bug Fixes

* **ci:** no SIGPIPE flake in staging-clear-conflicts ([#880](https://github.com/open-artifacts-ai/open-artifacts/issues/880)) ([d43f182](https://github.com/open-artifacts-ai/open-artifacts/commit/d43f1827f4ae25f068be418cdd7c101dd923a1f1))

## [0.77.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.76.0...v0.77.0) (2026-10-30)


### Features

* **hosted:** run oa:hosted in CI (hosted-ops.yml), prod gated, ephemeral owner tokens ([#848](https://github.com/open-artifacts-ai/open-artifacts/issues/848)) ([c93781e](https://github.com/open-artifacts-ai/open-artifacts/commit/c93781e982ffedeab91ffa84228830b6f07f4b44))

## [0.76.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.75.0...v0.76.0) (2026-10-30)


### Features

* **provision:** pin prod's broker Google sign-in client ([#875](https://github.com/open-artifacts-ai/open-artifacts/issues/875)) ([d44996e](https://github.com/open-artifacts-ai/open-artifacts/commit/d44996ee0e742096cb372dd7d1f1e0f62e5507dc))

## [0.75.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.74.1...v0.75.0) (2026-10-30)


### Features

* **ci:** migration locks: platform-db lock, guard holds edited server migrations ([#868](https://github.com/open-artifacts-ai/open-artifacts/issues/868)) ([d098c61](https://github.com/open-artifacts-ai/open-artifacts/commit/d098c6188861e3f7e80f703256a49f620dbdffe5))
* **provision:** unlock prod (PROD_UNLOCKED = true) ([#832](https://github.com/open-artifacts-ai/open-artifacts/issues/832)) ([866fe47](https://github.com/open-artifacts-ai/open-artifacts/commit/866fe470ce42bc7bd957d44077237c383c048c41))

## [0.74.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.74.0...v0.74.1) (2026-10-28)


### Bug Fixes

* **members:** uncertain invite title when emailed; T19 [#764](https://github.com/open-artifacts-ai/open-artifacts/issues/764) finds its person ([#834](https://github.com/open-artifacts-ai/open-artifacts/issues/834)) ([c44c1c0](https://github.com/open-artifacts-ai/open-artifacts/commit/c44c1c0608cff498c1036e01cd6fbe3b8fe93035))

## [0.74.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.73.0...v0.74.0) (2026-10-28)


### Features

* **dashboard:** P6 sign-in warnings: hosting line, invite and share reach, Access refusal ([#800](https://github.com/open-artifacts-ai/open-artifacts/issues/800)) ([aa3ebb6](https://github.com/open-artifacts-ai/open-artifacts/commit/aa3ebb610e441dc055eabc8920a6aa004ba95ebf))
* **spaces:** an Every space role is a floor: 409 managed_by_org_mapping (item 19) ([#820](https://github.com/open-artifacts-ai/open-artifacts/issues/820)) ([3ec6f12](https://github.com/open-artifacts-ai/open-artifacts/commit/3ec6f127c581ea93a02efe4f5f64c37539f8b48c))
* **viewer:** live sockets wait out the server's retry hint after an access change ([#816](https://github.com/open-artifacts-ai/open-artifacts/issues/816)) ([#821](https://github.com/open-artifacts-ai/open-artifacts/issues/821)) ([4d2abb0](https://github.com/open-artifacts-ai/open-artifacts/commit/4d2abb0a6a518a42be3a8b824ce722e9f9898b08))


### Bug Fixes

* **audit:** artifact delete, undelete and purge write audit rows ([#825](https://github.com/open-artifacts-ai/open-artifacts/issues/825)) ([fe3bcf7](https://github.com/open-artifacts-ai/open-artifacts/commit/fe3bcf72691ffb106411213dda4ff1da4141e8cf))
* **ci:** the prod migration guard compares with the version prod runs ([#822](https://github.com/open-artifacts-ai/open-artifacts/issues/822)) ([3cbb7ee](https://github.com/open-artifacts-ai/open-artifacts/commit/3cbb7eea06e7f38ad62cf023de1e996af0b16e62))
* **runtime:** review items 22, 23, 29, 38 (server and runtime package) ([#816](https://github.com/open-artifacts-ai/open-artifacts/issues/816)) ([4dcb23d](https://github.com/open-artifacts-ai/open-artifacts/commit/4dcb23d0fd244eeb990c1e270ed712a140f792e9))

## [0.73.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.72.0...v0.73.0) (2026-10-28)


### Features

* **dashboard:** Trash view: restore deleted artifacts within 30 days (item 9) ([#766](https://github.com/open-artifacts-ai/open-artifacts/issues/766)) ([be229c8](https://github.com/open-artifacts-ai/open-artifacts/commit/be229c82a98586a151b4cacd97009e13543326e0))
* **render:** the image view: one &lt;img&gt; of the entry, fit to the frame ([#783](https://github.com/open-artifacts-ai/open-artifacts/issues/783)) ([7e7bf36](https://github.com/open-artifacts-ai/open-artifacts/commit/7e7bf36f337a7193d07282eaed04208b8b813bd6))
* **spaces:** Every space group rows can't be removed or lowered below the group (item 19) ([#810](https://github.com/open-artifacts-ai/open-artifacts/issues/810)) ([8bf3cb2](https://github.com/open-artifacts-ai/open-artifacts/commit/8bf3cb285cdee10750266216c01c022e753bdea6))
* **spaces:** New space has "Add me as a manager", on by default ([#807](https://github.com/open-artifacts-ai/open-artifacts/issues/807)) ([b36b96d](https://github.com/open-artifacts-ai/open-artifacts/commit/b36b96d40e8a1c485230a2580d55b54b7f5f99d6))
* **viewer:** View only follows can.dataWrite on every install (review item 28) ([#794](https://github.com/open-artifacts-ai/open-artifacts/issues/794)) ([6ff1991](https://github.com/open-artifacts-ai/open-artifacts/commit/6ff199179376959f79f58f470904743f54c57547))


### Bug Fixes

* **auth-broker:** a late Google return goes back to the install as expired ([#809](https://github.com/open-artifacts-ai/open-artifacts/issues/809)) ([36e00c2](https://github.com/open-artifacts-ai/open-artifacts/commit/36e00c267a7e1ad1915f3554bd9ac933fc30519c))
* **auth:** later review items 13, 33, 36b, 40 ([#813](https://github.com/open-artifacts-ai/open-artifacts/issues/813)) ([2a6cdf2](https://github.com/open-artifacts-ai/open-artifacts/commit/2a6cdf2947508559277991641874479c375a7209))
* **spaces:** the creator manages a new space (addMe, default true) ([#806](https://github.com/open-artifacts-ai/open-artifacts/issues/806)) ([685c7e7](https://github.com/open-artifacts-ai/open-artifacts/commit/685c7e79e5fe0d9dee8e921bf4494f7b1e8c6751))
* **viewer:** the shell bridge follows the artifact's live access settings (item 38) ([#814](https://github.com/open-artifacts-ai/open-artifacts/issues/814)) ([695bd93](https://github.com/open-artifacts-ai/open-artifacts/commit/695bd9399bdc140eae2f773541aa35d9f04aab85))

## [0.72.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.71.0...v0.72.0) (2026-10-28)


### Features

* image artifact format (PNG, JPEG, GIF, WebP, SVG) with guarded migration 0017 ([#782](https://github.com/open-artifacts-ai/open-artifacts/issues/782)) ([eb5a450](https://github.com/open-artifacts-ai/open-artifacts/commit/eb5a450ea5419ffb7fefc5965f883bee676ad4df))
* **members:** Remove says they lose access to what was shared with them too (item 7) ([#796](https://github.com/open-artifacts-ai/open-artifacts/issues/796)) ([c709c18](https://github.com/open-artifacts-ai/open-artifacts/commit/c709c18b9cd502d2fc252302fff6f2754718f4a6))


### Bug Fixes

* **server:** P6 hosted gating, invite and share reach, AuthProviders.hosted, Access refusals (review 39, 11, 37, 36c, 12) ([#799](https://github.com/open-artifacts-ai/open-artifacts/issues/799)) ([45b8cbc](https://github.com/open-artifacts-ai/open-artifacts/commit/45b8cbc2ab594944ea4ab91c40a169491ab833f0))
* **spaces:** a shared space named Personal reads "Personal (shared)" ([#804](https://github.com/open-artifacts-ai/open-artifacts/issues/804)) ([656032c](https://github.com/open-artifacts-ai/open-artifacts/commit/656032c9ce7e5bbde71bf978205eca0ec32b6653))

## [0.71.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.70.0...v0.71.0) (2026-10-28)


### Features

* **upload:** say up front when the viewer can't open a file; map [#775](https://github.com/open-artifacts-ai/open-artifacts/issues/775)'s refusals ([#780](https://github.com/open-artifacts-ai/open-artifacts/issues/780)) ([46111de](https://github.com/open-artifacts-ai/open-artifacts/commit/46111de41c19b1a64823af6575934f16c5d9ec1c))


### Bug Fixes

* **members:** a removed member or guest stays removed (their shares are dropped) ([#795](https://github.com/open-artifacts-ai/open-artifacts/issues/795)) ([f8278d7](https://github.com/open-artifacts-ai/open-artifacts/commit/f8278d7798c89a82d9c23e5483fa524bf286933a))

## [0.70.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.69.1...v0.70.0) (2026-10-28)


### Features

* **ops:** redline-deploy puts a release candidate on the red-line installs ([#789](https://github.com/open-artifacts-ai/open-artifacts/issues/789)) ([c2965ad](https://github.com/open-artifacts-ai/open-artifacts/commit/c2965adbf1428eb87896754a92c64596ef0a58f7))
* **settings:** the owner sees why a sign-in method is off, on Instance ([#786](https://github.com/open-artifacts-ai/open-artifacts/issues/786)) ([de10dc9](https://github.com/open-artifacts-ai/open-artifacts/commit/de10dc938ec636732650949995a7e77879d82796))
* **spaces:** "Personal" is a reserved space name, shown inline; spaces e2e expects /me spaces ([#770](https://github.com/open-artifacts-ai/open-artifacts/issues/770)) ([9477aa1](https://github.com/open-artifacts-ai/open-artifacts/commit/9477aa17fcd931ce1a850bb6ba9670c74333d867))


### Bug Fixes

* refuse files no viewer can show (publish format guard) ([#775](https://github.com/open-artifacts-ai/open-artifacts/issues/775)) ([5beb0e8](https://github.com/open-artifacts-ai/open-artifacts/commit/5beb0e8a49b097e0d703d8b5ede91db1551dac01))
* **server:** sign-in config problems are logged and shown to owners; no codes without email ([#785](https://github.com/open-artifacts-ai/open-artifacts/issues/785)) ([c04c770](https://github.com/open-artifacts-ai/open-artifacts/commit/c04c7709b19d30594ef63df841987dafc9244166))

## [0.69.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.69.0...v0.69.1) (2026-10-28)


### Bug Fixes

* **directory:** P2.5 directory sync ([#767](https://github.com/open-artifacts-ai/open-artifacts/issues/767)) ([abeb28d](https://github.com/open-artifacts-ai/open-artifacts/commit/abeb28d9b7a5118fb8df35c593999f41b9c96375))

## [0.69.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.68.2...v0.69.0) (2026-10-28)


### Features

* **hosted:** the TIER var: provisioning derives FEATURES from it; Me reports it ([#772](https://github.com/open-artifacts-ai/open-artifacts/issues/772)) ([74b5fc6](https://github.com/open-artifacts-ai/open-artifacts/commit/74b5fc69a6370bd8b363906d2fec982551a842b6))
* **spaces:** Add people searches R.spaceCandidates; People reads restriction from its rows ([#764](https://github.com/open-artifacts-ai/open-artifacts/issues/764)) ([6f0a0a4](https://github.com/open-artifacts-ai/open-artifacts/commit/6f0a0a47781c44cbed84bd828ebdea436931090a))


### Bug Fixes

* **render:** binary or oversized code entries show a note with Download, never a hang ([#773](https://github.com/open-artifacts-ai/open-artifacts/issues/773)) ([151d78f](https://github.com/open-artifacts-ai/open-artifacts/commit/151d78feb0c672faca283dad327325a12b798e07))
* **server:** GET /me returns spaces; refuse "Personal" as a space name ([#768](https://github.com/open-artifacts-ai/open-artifacts/issues/768)) ([833e77d](https://github.com/open-artifacts-ai/open-artifacts/commit/833e77d594d93b40316e3899c0076c4dcbc8252b))

## [0.68.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.68.1...v0.68.2) (2026-10-27)


### Bug Fixes

* **auth:** log every code_send outcome; test OTP copy and outcome in D1 ([#754](https://github.com/open-artifacts-ai/open-artifacts/issues/754)) ([785e943](https://github.com/open-artifacts-ai/open-artifacts/commit/785e9433c7501d46821c7e31361d4c5d3138be7f))

## [0.68.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.68.0...v0.68.1) (2026-10-27)


### Bug Fixes

* **dashboard:** Access on direct sign-in, no Mine in shared spaces, live reconnects, truthful copy ([#749](https://github.com/open-artifacts-ai/open-artifacts/issues/749)) ([f78e362](https://github.com/open-artifacts-ai/open-artifacts/commit/f78e36279585536f9dd60de39c145786f8c551c1))

## [0.68.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.67.0...v0.68.0) (2026-10-27)


### Features

* **server:** POST /api/v1/admin/broker-check proves the install reaches its brokers ([#730](https://github.com/open-artifacts-ai/open-artifacts/issues/730)) ([87f1ec0](https://github.com/open-artifacts-ai/open-artifacts/commit/87f1ec07b77eddafe35d6c9c7c7637a600e2ca57))


### Bug Fixes

* **auth-broker:** separate per-install buckets for authorize and redeem ([#744](https://github.com/open-artifacts-ai/open-artifacts/issues/744)) ([37ef090](https://github.com/open-artifacts-ai/open-artifacts/commit/37ef0904b270ecaecd35ff4eb88e03d0f438943f))
* **dashboard:** a query error never renders as no results ([#747](https://github.com/open-artifacts-ai/open-artifacts/issues/747)) ([4954fa4](https://github.com/open-artifacts-ai/open-artifacts/commit/4954fa460e6347b9d76a0da3b6d58057df7ea0ad))
* **dashboard:** Departed lists only suspended or removed members ([#736](https://github.com/open-artifacts-ai/open-artifacts/issues/736)) ([802a890](https://github.com/open-artifacts-ai/open-artifacts/commit/802a8906174162fc9ac8125cb6903cb49f9a01be))
* **dashboard:** space managers can Restore a deleted artifact; truthful space-delete copy ([#743](https://github.com/open-artifacts-ai/open-artifacts/issues/743)) ([9dffd3b](https://github.com/open-artifacts-ai/open-artifacts/commit/9dffd3b97ce9ed1b80e3d62c4f9d413e7d97a907))
* **hosted:** health checks require /healthz to report this install's id ([#746](https://github.com/open-artifacts-ai/open-artifacts/issues/746)) ([027e35b](https://github.com/open-artifacts-ai/open-artifacts/commit/027e35bd7dbbf6a5029cf74dc615ce7811f9931f))
* **provision:** render DIRECTORY_BROKER_URL so hosted directory sync isn't dead ([#742](https://github.com/open-artifacts-ai/open-artifacts/issues/742)) ([1e6d945](https://github.com/open-artifacts-ai/open-artifacts/commit/1e6d945180145d0d2fd34dd9f161d29b1f1b00b7))
* **redline:** fixed spaces are per test domain; setup hook refusals give a reason after the key ([#738](https://github.com/open-artifacts-ai/open-artifacts/issues/738)) ([7f48733](https://github.com/open-artifacts-ai/open-artifacts/commit/7f487339b94cd7e197ea2d17066dd9f3b1614adf))
* **server:** GET /members honours ?status=, so Departed lists only suspended and removed members ([#737](https://github.com/open-artifacts-ai/open-artifacts/issues/737)) ([7416417](https://github.com/open-artifacts-ai/open-artifacts/commit/7416417eca17ee824cd3b5d95a28eebf0573ca6c))
* **setup:** six self-host setup fixes from review item 44 ([#750](https://github.com/open-artifacts-ai/open-artifacts/issues/750)) ([8388f79](https://github.com/open-artifacts-ai/open-artifacts/commit/8388f790c84594960a0006aba8d8261effae11d5))

## [0.67.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.66.2...v0.67.0) (2026-10-27)


### Features

* **brokers:** refusals after the signature verifies say stale or bad_flow ([#732](https://github.com/open-artifacts-ai/open-artifacts/issues/732)) ([a60394a](https://github.com/open-artifacts-ai/open-artifacts/commit/a60394aaaf8dff88d20166e4f80d1156d4f02ee0))

## [0.66.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.66.1...v0.66.2) (2026-10-27)


### Bug Fixes

* **broker-core:** rate-limit gate traffic per install, not one shared ip:unknown bucket ([#731](https://github.com/open-artifacts-ai/open-artifacts/issues/731)) ([8c89730](https://github.com/open-artifacts-ai/open-artifacts/commit/8c8973023b3dadbf6ae334b7476ebe56269c73d0))

## [0.66.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.66.0...v0.66.1) (2026-10-27)


### Performance Improvements

* **server:** publish doesn't wait on the artifact DO; the sweep recovers lost index and thumbnail jobs ([#728](https://github.com/open-artifacts-ai/open-artifacts/issues/728)) ([e3f4e99](https://github.com/open-artifacts-ai/open-artifacts/commit/e3f4e9921ab45641354317e739a21adbcfd93dc4))

## [0.66.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.65.0...v0.66.0) (2026-10-27)


### Features

* **broker-core:** gate refusals carry x-oa-gate: 1; doc codes and version skew ([#725](https://github.com/open-artifacts-ai/open-artifacts/issues/725)) ([c732aa4](https://github.com/open-artifacts-ai/open-artifacts/commit/c732aa4beacff7be67373dc9c2e493ad166ad203))
* **platform:** BrokerGate: installs reach the brokers through dispatch and scheduler props ([#720](https://github.com/open-artifacts-ai/open-artifacts/issues/720)) ([5d2162d](https://github.com/open-artifacts-ai/open-artifacts/commit/5d2162d9b5751cd6222da664fced018981921640))
* **server:** index_enqueue carries the DO's own ms (doMs) ([#727](https://github.com/open-artifacts-ai/open-artifacts/issues/727)) ([d3b6150](https://github.com/open-artifacts-ai/open-artifacts/commit/d3b6150cbb8bb5edc476956a0abdd807b78843a0))
* **server:** per-step publish timing; logs keep the runtime's support reference ([#723](https://github.com/open-artifacts-ai/open-artifacts/issues/723)) ([341f5bd](https://github.com/open-artifacts-ai/open-artifacts/commit/341f5bdf8fe36cce5ee82439ce24271e5099b055))
* **server:** reach the brokers through dispatch-props capabilities; directory sync driven by the scheduler ([#722](https://github.com/open-artifacts-ai/open-artifacts/issues/722)) ([cc1904c](https://github.com/open-artifacts-ai/open-artifacts/commit/cc1904c66baa8590c3e8ad26edd408ce26373878))

## [0.65.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.64.0...v0.65.0) (2026-10-27)


### Features

* **hosted:** redline-creds writes 0600 local copies for a local red-line run ([#711](https://github.com/open-artifacts-ai/open-artifacts/issues/711)) ([e88def5](https://github.com/open-artifacts-ai/open-artifacts/commit/e88def5f43279ff24c187bae610174d9097ded72))
* **mcp:** publish_artifact with only settings updates in place, no new version ([#681](https://github.com/open-artifacts-ai/open-artifacts/issues/681) D) ([#709](https://github.com/open-artifacts-ai/open-artifacts/issues/709)) ([1c72649](https://github.com/open-artifacts-ai/open-artifacts/commit/1c72649154c71904125efdc6356573beaf02c0f5))
* **server:** log wall ms of the publish-time index enqueue ([#717](https://github.com/open-artifacts-ai/open-artifacts/issues/717)) ([07c2fdc](https://github.com/open-artifacts-ai/open-artifacts/commit/07c2fdcbe5337c40c0da08b806f1614d18fdfdf5))


### Bug Fixes

* **redline:** sign-in capture asks for the first callback, names the r1. retry ([#713](https://github.com/open-artifacts-ai/open-artifacts/issues/713)) ([c780f98](https://github.com/open-artifacts-ai/open-artifacts/commit/c780f983912823a304a668b37ea20415b8b2d09d))

## [0.64.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.63.0...v0.64.0) (2026-10-27)


### Features

* **email:** From name is '&lt;install&gt; via Open Artifacts' on the shared sender ([#705](https://github.com/open-artifacts-ai/open-artifacts/issues/705)) ([bfea646](https://github.com/open-artifacts-ai/open-artifacts/commit/bfea646c9dad579bf1105f3ed291cb864e0c9b0a))
* **share:** "Who can change the live data" replaces Allow anonymous writes ([#681](https://github.com/open-artifacts-ai/open-artifacts/issues/681)) ([#707](https://github.com/open-artifacts-ai/open-artifacts/issues/707)) ([f59282a](https://github.com/open-artifacts-ai/open-artifacts/commit/f59282acd92a8fefe6bbeee8250a93ebb2682c21))

## [0.63.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.62.2...v0.63.0) (2026-10-27)


### Features

* dataWriters replaces allowAnonymousWrites; data_editors_only ([#681](https://github.com/open-artifacts-ai/open-artifacts/issues/681)) ([#689](https://github.com/open-artifacts-ai/open-artifacts/issues/689)) ([af92db4](https://github.com/open-artifacts-ai/open-artifacts/commit/af92db49e0af6a1d1ef5fc82531b3bad91c54206))

## [0.62.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.62.1...v0.62.2) (2026-10-27)


### Performance Improvements

* **viewer:** content link loads alongside the artifact's info; preconnect ([#693](https://github.com/open-artifacts-ai/open-artifacts/issues/693) part 2) ([#701](https://github.com/open-artifacts-ai/open-artifacts/issues/701)) ([698f377](https://github.com/open-artifacts-ai/open-artifacts/commit/698f3775b70496ff1850d70340ec2cc8ca2354d2))

## [0.62.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.62.0...v0.62.1) (2026-10-27)


### Bug Fixes

* **provision:** hosted installs send from the env's one sender, noreply@mail.&lt;app-zone&gt; ([#702](https://github.com/open-artifacts-ai/open-artifacts/issues/702)) ([bbb3402](https://github.com/open-artifacts-ai/open-artifacts/commit/bbb340263012f188a648856617132a35ddd06fc5))

## [0.62.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.61.0...v0.62.0) (2026-10-27)


### Features

* **api:** content-url names the version it serves ([#696](https://github.com/open-artifacts-ai/open-artifacts/issues/696)) ([dc3749b](https://github.com/open-artifacts-ai/open-artifacts/commit/dc3749b4bade2c20202ed9b9a9067d29aff91465))
* **viewer:** quiet loader and a timeout with Retry while an artifact opens ([#693](https://github.com/open-artifacts-ai/open-artifacts/issues/693)) ([#700](https://github.com/open-artifacts-ai/open-artifacts/issues/700)) ([f1434d2](https://github.com/open-artifacts-ai/open-artifacts/commit/f1434d2e5b743df095721d2d49daf0109048ac12))


### Bug Fixes

* **server:** accept the Turnstile test key by its own marker ([#697](https://github.com/open-artifacts-ai/open-artifacts/issues/697)) ([74586fe](https://github.com/open-artifacts-ai/open-artifacts/commit/74586fe92f1dd6a70b89286fdf06be9d8186ae57))
* **viewer:** never flash white while an artifact opens ([#693](https://github.com/open-artifacts-ai/open-artifacts/issues/693)) ([#695](https://github.com/open-artifacts-ai/open-artifacts/issues/695)) ([a231d68](https://github.com/open-artifacts-ai/open-artifacts/commit/a231d683f6b1d75dad967c43314269a240e7c29c))

## [0.61.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.60.0...v0.61.0) (2026-10-27)


### Features

* **hosted:** oa:hosted owner-token re-mints an install's owner PAT file ([#692](https://github.com/open-artifacts-ai/open-artifacts/issues/692)) ([714c336](https://github.com/open-artifacts-ai/open-artifacts/commit/714c336122adf94b663df716502e4a51d38c656e))

## [0.60.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.59.1...v0.60.0) (2026-10-26)


### Features

* **provision:** red-line installs get Turnstile's always-pass test pair; nothing else may ([#676](https://github.com/open-artifacts-ai/open-artifacts/issues/676)) ([b8d3014](https://github.com/open-artifacts-ai/open-artifacts/commit/b8d30144cb128afd5f2a4b07d5bec335eac5de47))
* **runtime:** subscribe says when live updates are paused (offline) ([#688](https://github.com/open-artifacts-ai/open-artifacts/issues/688)) ([1d9fcea](https://github.com/open-artifacts-ai/open-artifacts/commit/1d9fceaf743cb25004863755f7648ca52546fcc9))
* **server:** test builds accept Turnstile's test-key answer on live-hook installs only ([#677](https://github.com/open-artifacts-ai/open-artifacts/issues/677)) ([22d06d7](https://github.com/open-artifacts-ai/open-artifacts/commit/22d06d710878eaed9e8709db781bb597a83ed407))


### Bug Fixes

* **hosted:** upgrade and rollback read the env's Turnstile keys ([#683](https://github.com/open-artifacts-ai/open-artifacts/issues/683)) ([9cd19f7](https://github.com/open-artifacts-ai/open-artifacts/commit/9cd19f72420409010905bf510e31b85e13a95a34))
* **provision:** hosted assets upload with their Content-Type ([#678](https://github.com/open-artifacts-ai/open-artifacts/issues/678)) ([d505d71](https://github.com/open-artifacts-ai/open-artifacts/commit/d505d71049194e5c0e2a99f9f29ac2bcb608949b))
* **runtime:** a valid anon-id token doesn't spend the per-IP limit ([#685](https://github.com/open-artifacts-ai/open-artifacts/issues/685)) ([22f31a3](https://github.com/open-artifacts-ai/open-artifacts/commit/22f31a3fa54b811c9df53a8a94ee04e665220d36))
* **server:** /__oa/* is a JSON 404 on the app host, never the SPA shell ([#674](https://github.com/open-artifacts-ai/open-artifacts/issues/674)) ([a3283ab](https://github.com/open-artifacts-ai/open-artifacts/commit/a3283ab33723f2bef1be22aa00c010a6d3b4c561))
* **viewer:** tabs opened at once keep one anonymous id; demos handle refused writes ([#686](https://github.com/open-artifacts-ai/open-artifacts/issues/686)) ([fe30a5c](https://github.com/open-artifacts-ai/open-artifacts/commit/fe30a5cc328542aa5dac8c0e5744d8c7271d9bf8))

## [0.59.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.59.0...v0.59.1) (2026-10-26)


### Bug Fixes

* **hosted:** the CLI imports redline-creds by its .ts name, so node can load it ([#668](https://github.com/open-artifacts-ai/open-artifacts/issues/668)) ([5b5e641](https://github.com/open-artifacts-ai/open-artifacts/commit/5b5e641793106f15d1e19b9aa9533ff21372bdde))

## [0.59.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.58.3...v0.59.0) (2026-10-26)


### Features

* **hosted:** oa:hosted redline-creds sets the red-line suite's credentials ([#666](https://github.com/open-artifacts-ai/open-artifacts/issues/666)) ([43752e6](https://github.com/open-artifacts-ai/open-artifacts/commit/43752e622f1479017bc80d8b951865c7d84b2faa))

## [0.58.3](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.58.2...v0.58.3) (2026-10-26)


### Bug Fixes

* **scheduler:** a revoke that resolves to undefined is done ([#663](https://github.com/open-artifacts-ai/open-artifacts/issues/663)) ([5111d9f](https://github.com/open-artifacts-ai/open-artifacts/commit/5111d9f0fc7ff2c2734dd3a088f3a5c3300f18a1))

## [0.58.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.58.1...v0.58.2) (2026-10-26)


### Bug Fixes

* **release:** hosted bundles report the release version, not -dev+sha ([#660](https://github.com/open-artifacts-ai/open-artifacts/issues/660)) ([9e71e20](https://github.com/open-artifacts-ai/open-artifacts/commit/9e71e200d6e25c506acc923c50769869fabe524c))

## [0.58.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.58.0...v0.58.1) (2026-10-26)


### Bug Fixes

* **provision:** install CAS writes read RETURNING, not D1's meta.changes ([#658](https://github.com/open-artifacts-ai/open-artifacts/issues/658)) ([16a6c04](https://github.com/open-artifacts-ai/open-artifacts/commit/16a6c04b80f08a7eb61645dd8fcea482ce26cee9))

## [0.58.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.57.1...v0.58.0) (2026-10-26)


### Features

* **hosted:** delete revokes the directory grant first; purge owner email after 30 days ([#648](https://github.com/open-artifacts-ai/open-artifacts/issues/648)) ([b9f2598](https://github.com/open-artifacts-ai/open-artifacts/commit/b9f25983fa80f538bb3a123843153d0a981416e8))

## [0.57.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.57.0...v0.57.1) (2026-10-26)


### Bug Fixes

* **server:** oa:directory-disconnect keeps state and rejects on a failed revoke ([#654](https://github.com/open-artifacts-ai/open-artifacts/issues/654)) ([d3c04ea](https://github.com/open-artifacts-ai/open-artifacts/commit/d3c04ea91ac692ded14104a912f1d52e6a24ffc8))

## [0.57.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.56.0...v0.57.0) (2026-10-26)


### Features

* **inventory:** read-only HOSTS lookup for the red-line suite ([#652](https://github.com/open-artifacts-ai/open-artifacts/issues/652)) ([0f32319](https://github.com/open-artifacts-ai/open-artifacts/commit/0f32319803145e16829bc8eb69c3fa74a906006f))
* **ui:** shadcn overlays and sidebar respect reduced motion ([#260](https://github.com/open-artifacts-ai/open-artifacts/issues/260)) ([354b938](https://github.com/open-artifacts-ai/open-artifacts/commit/354b9380bfee1772f82a3652332223b9c67eef31))


### Bug Fixes

* **provision:** publish through R2's S3 API so conditional writes are enforced ([#650](https://github.com/open-artifacts-ai/open-artifacts/issues/650)) ([5e38482](https://github.com/open-artifacts-ai/open-artifacts/commit/5e384823d3c6a081876322bfa78df8423dde7200))

## [0.56.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.55.2...v0.56.0) (2026-10-26)


### Features

* **hosted:** oa:hosted CLI and the self-hosted provisioner adapter ([#636](https://github.com/open-artifacts-ai/open-artifacts/issues/636)) ([0d178cf](https://github.com/open-artifacts-ai/open-artifacts/commit/0d178cff556c83cc2099579641b694679bcd6e49))
* **provision:** hosted installs always have spaces on ([#634](https://github.com/open-artifacts-ai/open-artifacts/issues/634)) ([7a0dd62](https://github.com/open-artifacts-ai/open-artifacts/commit/7a0dd62771365370fb7a32bae4e82d8f751f5461))
* **server:** read-only POST /__test/audit hook ([#642](https://github.com/open-artifacts-ai/open-artifacts/issues/642)) ([7df1171](https://github.com/open-artifacts-ai/open-artifacts/commit/7df1171c9831cfac9455018f7d3ab68afc940354))

## [0.55.2](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.55.1...v0.55.2) (2026-10-25)


### Bug Fixes

* **setup:** no step requires Access vars or the Access secret when access isn't in AUTH_PROVIDERS ([#632](https://github.com/open-artifacts-ai/open-artifacts/issues/632)) ([7ffa990](https://github.com/open-artifacts-ai/open-artifacts/commit/7ffa990481bb29202bfbc9649757eaad0bd28853))

## [0.55.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.55.0...v0.55.1) (2026-10-25)


### Bug Fixes

* **setup:** the access step is done (not needed) when access isn't in AUTH_PROVIDERS ([#629](https://github.com/open-artifacts-ai/open-artifacts/issues/629)) ([e2f83f3](https://github.com/open-artifacts-ai/open-artifacts/commit/e2f83f32fe4e31bafa858351ffd94b74ba79cd46))

## [0.55.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.54.0...v0.55.0) (2026-10-25)


### Features

* self-host Geist, no Google Fonts anywhere ([#625](https://github.com/open-artifacts-ai/open-artifacts/issues/625)) ([a670e16](https://github.com/open-artifacts-ai/open-artifacts/commit/a670e16d531a577662f36c6b22a1119553a2e13b))

## [0.54.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.53.0...v0.54.0) (2026-10-25)


### Features

* **server:** owner-only directory disconnect plus platform system job ([#616](https://github.com/open-artifacts-ai/open-artifacts/issues/616)) ([a4e1f2e](https://github.com/open-artifacts-ai/open-artifacts/commit/a4e1f2e027c443eee27f2716b71c41e877aed842))

## [0.53.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.52.0...v0.53.0) (2026-10-25)


### Features

* **server:** delete audit events past 400 days in the daily cron ([#615](https://github.com/open-artifacts-ai/open-artifacts/issues/615)) ([17eac9f](https://github.com/open-artifacts-ai/open-artifacts/commit/17eac9fa41cd3cbaaab7f32ded124ab6158046eb))


### Bug Fixes

* **auth:** a revoked session on the break-glass card goes to sign-in ([#612](https://github.com/open-artifacts-ai/open-artifacts/issues/612)) ([5279834](https://github.com/open-artifacts-ai/open-artifacts/commit/52798342a8131d84b17017137bfeee5594f24b9d))

## [0.52.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.51.0...v0.52.0) (2026-10-25)


### Features

* **auth:** directory break-glass card for the locked-out owner ([#611](https://github.com/open-artifacts-ai/open-artifacts/issues/611)) ([6b25371](https://github.com/open-artifacts-ai/open-artifacts/commit/6b2537184ce093e270163f917f696f2dd7979c37))

## [0.51.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.50.0...v0.51.0) (2026-10-25)


### Features

* **server:** feature flags; frozen never widens (P3 T15) ([#596](https://github.com/open-artifacts-ai/open-artifacts/issues/596)) ([ead056a](https://github.com/open-artifacts-ai/open-artifacts/commit/ead056a3154a401fab3001d4d15ee827d32570e2))
* **server:** usage_off feature flag (P3 T19) ([#603](https://github.com/open-artifacts-ai/open-artifacts/issues/603)) ([4d005a7](https://github.com/open-artifacts-ai/open-artifacts/commit/4d005a7830c558e27c1e2a30fa75d24e50255ef6))


### Bug Fixes

* **server:** a restricted member's PAT is refused at /mcp ([#606](https://github.com/open-artifacts-ai/open-artifacts/issues/606)) ([3ab8b1e](https://github.com/open-artifacts-ai/open-artifacts/commit/3ab8b1e162c18e02ca2aef300ea0105364d6f364))

## [0.50.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.49.0...v0.50.0) (2026-10-25)


### Features

* **server:** GET /me answers break_glass_required for the mismatch owner (P3 T18) ([#599](https://github.com/open-artifacts-ai/open-artifacts/issues/599)) ([6300906](https://github.com/open-artifacts-ai/open-artifacts/commit/63009062e79ec1a4e76687bacbd6556d187e350d))

## [0.49.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.48.0...v0.49.0) (2026-10-25)


### Features

* **server:** informational staleAt, session cap, break-glass (P3 T18) ([#597](https://github.com/open-artifacts-ai/open-artifacts/issues/597)) ([3bdd08c](https://github.com/open-artifacts-ai/open-artifacts/commit/3bdd08ca81c6dc6dc5e1b9ebed5cde6f06f18318))

## [0.48.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.47.1...v0.48.0) (2026-10-25)


### Features

* **server:** apply directory state by identity, never by email (P3 T14) ([#592](https://github.com/open-artifacts-ai/open-artifacts/issues/592)) ([60ba7df](https://github.com/open-artifacts-ai/open-artifacts/commit/60ba7df27cebf04047b2b2020016088f804841b5))

## [0.47.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.47.0...v0.47.1) (2026-10-25)


### Bug Fixes

* **server:** actions on an org admin are owner-only ([#475](https://github.com/open-artifacts-ai/open-artifacts/issues/475)) ([#553](https://github.com/open-artifacts-ai/open-artifacts/issues/553)) ([75e9c8f](https://github.com/open-artifacts-ai/open-artifacts/commit/75e9c8f311acb6f455c1e4c5ecdcf3cf086aadf8))
* **server:** deriveKey refuses content key labels at runtime ([#591](https://github.com/open-artifacts-ai/open-artifacts/issues/591)) ([977391c](https://github.com/open-artifacts-ai/open-artifacts/commit/977391cf63b6c3506f2ec2e11a666daf1a69e18b))

## [0.47.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.46.0...v0.47.0) (2026-10-25)


### Features

* **dashboard:** handle the 409 conflict on Details, Move and Share visibility ([#586](https://github.com/open-artifacts-ai/open-artifacts/issues/586)) ([44978df](https://github.com/open-artifacts-ai/open-artifacts/commit/44978dfabc30ee8a8bb10fea69676ee98cf81785))
* **provision:** carry the install's domains into both registry copies ([#582](https://github.com/open-artifacts-ai/open-artifacts/issues/582)) ([c9d12f6](https://github.com/open-artifacts-ai/open-artifacts/commit/c9d12f6aafe791d1c507f1a217ad24df1372efa1))
* **server:** DirectorySync polling, reconcile and health (P3 T13) ([#575](https://github.com/open-artifacts-ai/open-artifacts/issues/575)) ([f1180d3](https://github.com/open-artifacts-ai/open-artifacts/commit/f1180d3a174a4e7b225a64a7c94d0e89264e4c37))
* **settings:** agent identity cards for connected agents ([#587](https://github.com/open-artifacts-ai/open-artifacts/issues/587)) ([d6847e5](https://github.com/open-artifacts-ai/open-artifacts/commit/d6847e5da47fc9b2979ee087eafdf3387e5fe94e))
* **settings:** the directory connect confirm step ([#580](https://github.com/open-artifacts-ai/open-artifacts/issues/580)) ([4d76fe2](https://github.com/open-artifacts-ai/open-artifacts/commit/4d76fe253580d1814d4498ee4f92cfb28bf64fec))


### Bug Fixes

* **settings:** a non-owner's pending line reads "Expires", not "Confirm by" ([#588](https://github.com/open-artifacts-ai/open-artifacts/issues/588)) ([7f94aa8](https://github.com/open-artifacts-ai/open-artifacts/commit/7f94aa8a52cf7bbfc26484bebdb6a2710a8b6e9e))

## [0.46.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.45.0...v0.46.0) (2026-10-24)


### Features

* **directory-broker:** per-env config test and deploy wiring ([#579](https://github.com/open-artifacts-ai/open-artifacts/issues/579)) ([bd4a784](https://github.com/open-artifacts-ai/open-artifacts/commit/bd4a784e08eb949b89e3c7b657f09e96e0770f22))
* **server:** directory connection via a separate directory broker (P3 T12) ([#564](https://github.com/open-artifacts-ai/open-artifacts/issues/564)) ([45890f3](https://github.com/open-artifacts-ai/open-artifacts/commit/45890f35c9082ccc5fc6ee6c09cd6fbdb5e31fac))
* **server:** DirectorySync DO class and binding, inert (P3 T13a) ([#571](https://github.com/open-artifacts-ai/open-artifacts/issues/571)) ([da64a86](https://github.com/open-artifacts-ai/open-artifacts/commit/da64a864df54a455ec3a274b6a9a998cb3d2186d))
* **server:** identity cards for connected agents ([#559](https://github.com/open-artifacts-ai/open-artifacts/issues/559)) ([d4b509f](https://github.com/open-artifacts-ai/open-artifacts/commit/d4b509f2fc8f4633a0c864cc2bea088883902449))


### Bug Fixes

* **provision:** hosted installs always join by invite ([#573](https://github.com/open-artifacts-ai/open-artifacts/issues/573)) ([8a2b9f8](https://github.com/open-artifacts-ai/open-artifacts/commit/8a2b9f86233e987dfbcdecce72842d7440694631))
* **provision:** refuse a Cloudflare token within 5 days of expiry ([#547](https://github.com/open-artifacts-ai/open-artifacts/issues/547)) ([e0691f4](https://github.com/open-artifacts-ai/open-artifacts/commit/e0691f44916cc3059bc14fab0d696b1a9b83d036))
* **provision:** write the registry under install:&lt;id&gt;, the key the broker reads ([#566](https://github.com/open-artifacts-ai/open-artifacts/issues/566)) ([09f4855](https://github.com/open-artifacts-ai/open-artifacts/commit/09f48556dc41a94439cced0f0995bd7221cce0a0))
* **server:** hosted installs admit by invite only ([#574](https://github.com/open-artifacts-ai/open-artifacts/issues/574)) ([e0c2386](https://github.com/open-artifacts-ai/open-artifacts/commit/e0c23860c29d62c45259417ff0d02c011afd0bb9))

## [0.45.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.44.0...v0.45.0) (2026-10-24)


### Features

* **auth-broker:** per-env config for staging and prod ([#561](https://github.com/open-artifacts-ai/open-artifacts/issues/561)) ([3d97d90](https://github.com/open-artifacts-ai/open-artifacts/commit/3d97d904c0eb31a3b6ac48adf009f80135efccca))
* **dashboard:** validate space names, say when a group's access just changed ([#550](https://github.com/open-artifacts-ai/open-artifacts/issues/550)) ([a3e5917](https://github.com/open-artifacts-ai/open-artifacts/commit/a3e5917fd7de58b4c219068ca96bb8e4ea2500e3))


### Bug Fixes

* **provision:** reserve the directory slug ([#562](https://github.com/open-artifacts-ai/open-artifacts/issues/562)) ([0edad66](https://github.com/open-artifacts-ai/open-artifacts/commit/0edad66a1d14d03bd20ecf96807073eae1467e1e))

## [0.44.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.43.0...v0.44.0) (2026-10-24)


### Features

* **landing:** hero leads with Open Artifacts; Cloudflare only for self-host ([#421](https://github.com/open-artifacts-ai/open-artifacts/issues/421)) ([#554](https://github.com/open-artifacts-ai/open-artifacts/issues/554)) ([7d57ef5](https://github.com/open-artifacts-ai/open-artifacts/commit/7d57ef50bfb5cad12fa2377fe4b6adaa75b5d7f4))
* **server:** content host revocation in D1 (P3 T11) ([#544](https://github.com/open-artifacts-ai/open-artifacts/issues/544)) ([b7720e7](https://github.com/open-artifacts-ai/open-artifacts/commit/b7720e70a2aaf8535aa8bdfd093444a0b71f8f96))
* **server:** publish into spaces, move, transfer, MCP (P3 T10) ([#534](https://github.com/open-artifacts-ai/open-artifacts/issues/534)) ([13dc9d0](https://github.com/open-artifacts-ai/open-artifacts/commit/13dc9d0d9c65b1e77bd7fd5e8106dec0aa7739d7))


### Bug Fixes

* **ops:** the signing key script no longer requires a prod reviewer ([#545](https://github.com/open-artifacts-ai/open-artifacts/issues/545)) ([b507e93](https://github.com/open-artifacts-ai/open-artifacts/commit/b507e937f32bb8a6e2bddef1e0a8c9c673d6bff8))
* **viewer:** a live swap keeps the exact offset when it fits; re-report after restore and on resize ([#546](https://github.com/open-artifacts-ai/open-artifacts/issues/546)) ([c3d4fc1](https://github.com/open-artifacts-ai/open-artifacts/commit/c3d4fc1fcc28cca1557f0c55bcaf7fa1d5c8ae28))

## [0.43.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.42.0...v0.43.0) (2026-10-24)


### Features

* **server:** spaces API and space-wide narrowing (P3 T9) ([#527](https://github.com/open-artifacts-ai/open-artifacts/issues/527)) ([c0c5ada](https://github.com/open-artifacts-ai/open-artifacts/commit/c0c5adac24e898ae6be74e37f561df1ddea57da5))


### Bug Fixes

* **viewer:** live versions swap while you scroll or have the panel open, and keep your place ([#542](https://github.com/open-artifacts-ai/open-artifacts/issues/542)) ([9bf0d41](https://github.com/open-artifacts-ai/open-artifacts/commit/9bf0d41a597795c0d05ed88ce76efea4504b0a0a))

## [0.42.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.41.0...v0.42.0) (2026-10-24)


### Features

* **provision:** pin the release signing public keys; refuse a key while unpinned ([#536](https://github.com/open-artifacts-ai/open-artifacts/issues/536)) ([7f96e7e](https://github.com/open-artifacts-ai/open-artifacts/commit/7f96e7e94496e01844be5229b9df8bef96b51950))
* **scheduler:** nightly jobs for hosted installs ([#531](https://github.com/open-artifacts-ai/open-artifacts/issues/531)) ([390b17f](https://github.com/open-artifacts-ai/open-artifacts/commit/390b17fd4fda03fa1e5aa352f412f2e7ca8bd8f6))
* **server:** per-user presence closes live sockets (P3 T7b) ([#503](https://github.com/open-artifacts-ai/open-artifacts/issues/503)) ([5061994](https://github.com/open-artifacts-ai/open-artifacts/commit/5061994d086401b8d92e78c34d7e825bfb2a165a))
* **server:** user status, admission seam with P2 (P3 T6) ([#515](https://github.com/open-artifacts-ai/open-artifacts/issues/515)) ([ed48a9b](https://github.com/open-artifacts-ai/open-artifacts/commit/ed48a9b5420ff587b754c85a96bb149c8b4582b6))

## [0.41.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.40.1...v0.41.0) (2026-10-24)


### Features

* **server:** UserPresence DO class, unused (P3 T7a) ([#502](https://github.com/open-artifacts-ai/open-artifacts/issues/502)) ([11155de](https://github.com/open-artifacts-ai/open-artifacts/commit/11155de3cd4e9b655d87f5b726f9acd144222999))


### Bug Fixes

* **server:** answer only the configured app and content hosts ([#518](https://github.com/open-artifacts-ai/open-artifacts/issues/518)) ([1681e10](https://github.com/open-artifacts-ai/open-artifacts/commit/1681e10a83cfa88065a44f3e61c4c936764ac28d))
* **viewer:** links to app pages are blocked in place with a note ([#525](https://github.com/open-artifacts-ai/open-artifacts/issues/525)) ([#530](https://github.com/open-artifacts-ai/open-artifacts/issues/530)) ([dd9b3e5](https://github.com/open-artifacts-ai/open-artifacts/commit/dd9b3e58d252bae443e4ff248a90e7c699a7e7c1))

## [0.40.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.40.0...v0.40.1) (2026-10-24)


### Bug Fixes

* **viewer:** in-artifact links: /a/ in place, external links in the same tab via the shell (P0) ([#512](https://github.com/open-artifacts-ai/open-artifacts/issues/512)) ([3012b51](https://github.com/open-artifacts-ai/open-artifacts/commit/3012b51447e9be8664b75d07450f226b051bd39b))

## [0.40.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.39.0...v0.40.0) (2026-10-24)


### Features

* **provision:** upgrade, rollback and delete for hosted installs ([#490](https://github.com/open-artifacts-ai/open-artifacts/issues/490)) ([5815742](https://github.com/open-artifacts-ai/open-artifacts/commit/58157423ccb8ba28f553fd1d96def9c6a44a88b8))

## [0.39.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.38.0...v0.39.0) (2026-10-23)


### Features

* **server:** audit events incl. shares, visibility and sign-ins (P3 T8) ([#501](https://github.com/open-artifacts-ai/open-artifacts/issues/501)) ([0c632e0](https://github.com/open-artifacts-ai/open-artifacts/commit/0c632e056153affe222986f6807bea2aa2dbac6d))

## [0.38.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.37.0...v0.38.0) (2026-10-23)


### Features

* **ui:** shadcn Alert tones, Textarea, Checkbox and Kbd ([#507](https://github.com/open-artifacts-ai/open-artifacts/issues/507)) ([df1f81d](https://github.com/open-artifacts-ai/open-artifacts/commit/df1f81d276dfb6073cdb577708426eaddaa41c55))

## [0.37.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.36.0...v0.37.0) (2026-10-23)


### Features

* **layout:** sync-health banner; hide usage when off (P4 T4) ([#441](https://github.com/open-artifacts-ai/open-artifacts/issues/441)) ([0af3b3b](https://github.com/open-artifacts-ai/open-artifacts/commit/0af3b3b94266949105ebaf0284d7919792142ac5))
* **viewer:** one versions control, the chip opens a searchable Versions panel ([#471](https://github.com/open-artifacts-ai/open-artifacts/issues/471)) ([#494](https://github.com/open-artifacts-ai/open-artifacts/issues/494)) ([d303c96](https://github.com/open-artifacts-ai/open-artifacts/commit/d303c96b5a3b4342330df6026127ef49c52adf87))

## [0.36.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.35.0...v0.36.0) (2026-10-23)


### Features

* **dashboard:** reset a member's Google link (P4 Task 16) ([#452](https://github.com/open-artifacts-ai/open-artifacts/issues/452)) ([0b3595e](https://github.com/open-artifacts-ai/open-artifacts/commit/0b3595edf3c86932f11b7cb153e62112577413e7))
* **dashboard:** say access is gone on a space-scoped 404 ([#491](https://github.com/open-artifacts-ai/open-artifacts/issues/491)) ([9a0e93b](https://github.com/open-artifacts-ai/open-artifacts/commit/9a0e93b4feff65477fbb6ac49e3dd21922b8e85f))


### Bug Fixes

* **copy:** say manually, not by hand ([#487](https://github.com/open-artifacts-ai/open-artifacts/issues/487)) ([d0c0905](https://github.com/open-artifacts-ai/open-artifacts/commit/d0c090567970f6e8a3192e4d74540a925247f556))
* **release:** deploy-prod's test-hooks check gets its temp dir under --ci; hosted signing skips before the key ceremony ([#495](https://github.com/open-artifacts-ai/open-artifacts/issues/495)) ([ea3db24](https://github.com/open-artifacts-ai/open-artifacts/commit/ea3db24f5a213a189418b9c81a58d0093d8384b7))
* **shared:** Google-linked hosted mock members have a lastSeenAt ([#496](https://github.com/open-artifacts-ai/open-artifacts/issues/496)) ([c26a40a](https://github.com/open-artifacts-ai/open-artifacts/commit/c26a40a25e548deaee636f1e5c0bc9b6d80ceeb2))

## [0.35.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.34.0...v0.35.0) (2026-10-23)


### Features

* **dashboard:** transfer a departed person's artifacts (P4 Task 13) ([#457](https://github.com/open-artifacts-ai/open-artifacts/issues/457)) ([d8c15a5](https://github.com/open-artifacts-ai/open-artifacts/commit/d8c15a51432c5d1af5ef7cb8b6d905a4fadf4cdf))
* **provision:** release signer, R2 release reader, signed floor (T3b) ([#468](https://github.com/open-artifacts-ai/open-artifacts/issues/468)) ([64396fb](https://github.com/open-artifacts-ai/open-artifacts/commit/64396fbd906bfbbe3c851f1d30c9df185dbbfc47))
* **server:** space-aware list and search with SQL levels (P3 T4) ([#481](https://github.com/open-artifacts-ai/open-artifacts/issues/481)) ([96f9c6c](https://github.com/open-artifacts-ai/open-artifacts/commit/96f9c6c93a554e6017200e970a1fcb62ef4978e5))

## [0.34.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.33.1...v0.34.0) (2026-10-23)


### Features

* **auth-broker:** stateless Google broker returning raw ID tokens (P2 T11) ([#396](https://github.com/open-artifacts-ai/open-artifacts/issues/396)) ([ebc04f2](https://github.com/open-artifacts-ai/open-artifacts/commit/ebc04f28ffa53ee58429e685e5fdc61674809169))
* **dashboard:** space People, manual and synced (P4 Task 12) ([#465](https://github.com/open-artifacts-ai/open-artifacts/issues/465)) ([fce185c](https://github.com/open-artifacts-ai/open-artifacts/commit/fce185cd70e3c6c4314a4dd5da0afb298e308b77))
* **dashboard:** spaces admin, group mappings, Every space and manager mapping (P4 Tasks 10, 11) ([#443](https://github.com/open-artifacts-ai/open-artifacts/issues/443)) ([0ced676](https://github.com/open-artifacts-ai/open-artifacts/commit/0ced6764452cf8d55d90f6308afe56536274208f))
* **dashboard:** View only chip for read-only viewers (P4 D10) ([#428](https://github.com/open-artifacts-ai/open-artifacts/issues/428)) ([6f36f58](https://github.com/open-artifacts-ai/open-artifacts/commit/6f36f580bd6b4b705dcd788bffeb081e47c6e0ff))
* **shared:** Google-linked members in hosted mocks; owner_only for admin link resets ([#453](https://github.com/open-artifacts-ai/open-artifacts/issues/453)) ([6a6ac8d](https://github.com/open-artifacts-ai/open-artifacts/commit/6a6ac8d716add42ad64cd4104db48adf32221f34))


### Bug Fixes

* **auth:** only the owner can reset an admin's Google link (owner_only) ([#474](https://github.com/open-artifacts-ai/open-artifacts/issues/474)) ([ba3962a](https://github.com/open-artifacts-ai/open-artifacts/commit/ba3962a75a062091cd0859af12c83404b5dfe4fe))

## [0.33.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.33.0...v0.33.1) (2026-10-23)


### Bug Fixes

* **ci:** skip deploy-prod with a notice when prod isn't installed ([#172](https://github.com/open-artifacts-ai/open-artifacts/issues/172)) ([#404](https://github.com/open-artifacts-ai/open-artifacts/issues/404)) ([05deecd](https://github.com/open-artifacts-ai/open-artifacts/commit/05deecd069238a9e5832ff02eae4529e3518cd72))
* **library:** ?space= is the library's only on library routes ([#464](https://github.com/open-artifacts-ai/open-artifacts/issues/464)) ([25cd366](https://github.com/open-artifacts-ai/open-artifacts/commit/25cd36686187690dd66ea657d3835189be61ca2d))
* **shared:** hosted mocks list by space (scope=space and spaces) ([#449](https://github.com/open-artifacts-ai/open-artifacts/issues/449)) ([97ef69a](https://github.com/open-artifacts-ai/open-artifacts/commit/97ef69ac9aff01a0661d673bc76adf31594ba5cb))

## [0.33.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.32.0...v0.33.0) (2026-10-22)


### Features

* **dashboard:** choose a space when uploading (P4 Task 7) ([#451](https://github.com/open-artifacts-ai/open-artifacts/issues/451)) ([32354a7](https://github.com/open-artifacts-ai/open-artifacts/commit/32354a788b22e11dfc7bea9f6f3af5bea9b2c8f0))

## [0.32.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.31.0...v0.32.0) (2026-10-22)


### Features

* **test-hooks:** gated /__test/* hooks for the cross-tenant suite (P2 T14) ([#393](https://github.com/open-artifacts-ai/open-artifacts/issues/393)) ([de85313](https://github.com/open-artifacts-ai/open-artifacts/commit/de8531398886bfc43d1f0348a7875a73d936aaac))

## [0.31.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.30.0...v0.31.0) (2026-10-22)


### Features

* **auth:** sign-in events and CPU budgets (P2 T10) ([#389](https://github.com/open-artifacts-ai/open-artifacts/issues/389)) ([2adcf13](https://github.com/open-artifacts-ai/open-artifacts/commit/2adcf13da8f92d7a551732e455d5599ceeed0724))
* **dashboard:** spaces in the sidebar and the space marker (P4 Task 6) ([#448](https://github.com/open-artifacts-ai/open-artifacts/issues/448)) ([7efcdac](https://github.com/open-artifacts-ai/open-artifacts/commit/7efcdacb06606375f91e16ac5c71adbba33531b1))

## [0.30.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.29.0...v0.30.0) (2026-10-22)


### Features

* **authz:** guests are read-only under direct sign-in (P2 T9) ([#386](https://github.com/open-artifacts-ai/open-artifacts/issues/386)) ([8648244](https://github.com/open-artifacts-ai/open-artifacts/commit/8648244fd6edfe0ddf4f3c3f97e6e20ce3d42cc4))

## [0.29.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.28.0...v0.29.0) (2026-10-22)


### Features

* **auth:** code sign-in routes (P2 T8) ([#384](https://github.com/open-artifacts-ai/open-artifacts/issues/384)) ([91e6d64](https://github.com/open-artifacts-ai/open-artifacts/commit/91e6d64b03efd9b015fb0282196fefdbd031c668))
* **dashboard:** public links off per space in the Share panel (P4 Task 9) ([#445](https://github.com/open-artifacts-ai/open-artifacts/issues/445)) ([1963354](https://github.com/open-artifacts-ai/open-artifacts/commit/1963354eacb785fcc7a917bc735a6b70f77e456c))
* **shared:** space People contract: member manager rule, frozen-sync removal, groups role/via, paging, member_synced, allMembers ([#446](https://github.com/open-artifacts-ai/open-artifacts/issues/446)) ([598650c](https://github.com/open-artifacts-ai/open-artifacts/commit/598650c83856f3ec9fc34ab0ded1b20c6e697b8a))
* **shared:** space-manager mappings, org Every-space mappings, directory_mapping_off (contract) ([#422](https://github.com/open-artifacts-ai/open-artifacts/issues/422)) ([f360744](https://github.com/open-artifacts-ai/open-artifacts/commit/f3607443e79bd8e3bcd7eea31735249d686f8892))

## [0.28.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.27.0...v0.28.0) (2026-10-22)


### Features

* **auth:** providers endpoint, Google sign-in routes, Me sign-in fields (P2 T6) ([#380](https://github.com/open-artifacts-ai/open-artifacts/issues/380)) ([8221a95](https://github.com/open-artifacts-ai/open-artifacts/commit/8221a95ac9df1717a5a69e35c02d1c412ee741a9))

## [0.27.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.26.1...v0.27.0) (2026-10-22)


### Features

* **auth:** admission, linking and code eligibility (P2 T5) ([#375](https://github.com/open-artifacts-ai/open-artifacts/issues/375)) ([8a34089](https://github.com/open-artifacts-ai/open-artifacts/commit/8a34089b1f3bb0d3a700be43180db0cbff6579b8))
* **dashboard:** Google directory page, held sweeps and restricted groups (P4 Tasks 17, 18) ([#437](https://github.com/open-artifacts-ai/open-artifacts/issues/437)) ([70f7439](https://github.com/open-artifacts-ai/open-artifacts/commit/70f74396fe81045d771030ca17c77312f14db995))
* **dashboard:** restricted members, badge plus row menu (P4 Task 15) ([#439](https://github.com/open-artifacts-ai/open-artifacts/issues/439)) ([393103b](https://github.com/open-artifacts-ai/open-artifacts/commit/393103b668aa930b3adaf84bae5143c729e77191))

## [0.26.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.26.0...v0.26.1) (2026-10-22)


### Bug Fixes

* **provision:** signed release records cover assets, template and migrations; prod locked ([#426](https://github.com/open-artifacts-ai/open-artifacts/issues/426) review) ([#435](https://github.com/open-artifacts-ai/open-artifacts/issues/435)) ([1d06125](https://github.com/open-artifacts-ai/open-artifacts/commit/1d061253991b7923367de691d46d42ba4d0281e1))

## [0.26.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.25.0...v0.26.0) (2026-10-22)


### Features

* **dashboard:** hosted sign-in, Google plus emailed codes (P4 Task 14) ([#430](https://github.com/open-artifacts-ai/open-artifacts/issues/430)) ([e77e183](https://github.com/open-artifacts-ai/open-artifacts/commit/e77e183fdf0dcdcf10640699ca01eddd23bdd41a))

## [0.25.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.24.0...v0.25.0) (2026-10-22)


### Features

* **auth:** Google ID token verification and the direct transport (P2 T4) ([#372](https://github.com/open-artifacts-ai/open-artifacts/issues/372)) ([d79438c](https://github.com/open-artifacts-ai/open-artifacts/commit/d79438c6cb577611ed0dd23363717719112d6472))

## [0.24.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.23.1...v0.24.0) (2026-10-22)


### Features

* **auth:** provider interface, derived-key cookies, session epoch and tenant (P2 T2) ([#369](https://github.com/open-artifacts-ai/open-artifacts/issues/369)) ([2a6534f](https://github.com/open-artifacts-ai/open-artifacts/commit/2a6534fcba8358339614867742d251c334b138bf))
* **provision:** WfpProvisioner.create on Workers for Platforms ([#426](https://github.com/open-artifacts-ai/open-artifacts/issues/426)) ([635a08f](https://github.com/open-artifacts-ai/open-artifacts/commit/635a08f4be9bd36f048b4de3b19ba4fba2d7e2e6))

## [0.23.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.23.0...v0.23.1) (2026-10-22)


### Bug Fixes

* **dashboard:** making an artifact public keeps anonymous writes on ([#418](https://github.com/open-artifacts-ai/open-artifacts/issues/418)) ([#419](https://github.com/open-artifacts-ai/open-artifacts/issues/419)) ([7ad1b14](https://github.com/open-artifacts-ai/open-artifacts/commit/7ad1b149db46f992ab6fa51cce0bb0ea278f629d))
* **server:** answer only the configured app and content hosts (P1 6b) ([#415](https://github.com/open-artifacts-ai/open-artifacts/issues/415)) ([c060b0a](https://github.com/open-artifacts-ai/open-artifacts/commit/c060b0aecd2e5307c4d137462576866f377adb7d))
* **setup:** exact welcome lookup, no ownership moves on --upgrade ([#417](https://github.com/open-artifacts-ai/open-artifacts/issues/417)) ([38c214a](https://github.com/open-artifacts-ai/open-artifacts/commit/38c214ad268bac91a406d64041679778954c491a))

## [0.23.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.22.0...v0.23.0) (2026-10-21)


### Features

* **dashboard:** hosted P4 permissions from can (Task 3) ([#382](https://github.com/open-artifacts-ai/open-artifacts/issues/382)) ([a8ea6fb](https://github.com/open-artifacts-ai/open-artifacts/commit/a8ea6fbec5b46790bc5cd33f723d14f1e90a7a2a))
* **dashboard:** restrict_admin and code_unavailable error copy ([#399](https://github.com/open-artifacts-ai/open-artifacts/issues/399)) ([2d3a7cb](https://github.com/open-artifacts-ai/open-artifacts/commit/2d3a7cbfde02947fedf1f1d6297c7f0b6d8031b2))
* **library:** space filter in the URL and query (P4 Task 5) ([#416](https://github.com/open-artifacts-ai/open-artifacts/issues/416)) ([88b202c](https://github.com/open-artifacts-ai/open-artifacts/commit/88b202c8199490020bc3acd5491103d4179b409c))
* **ops:** prod setup switches to team email (mail.leourbina.com) ([#409](https://github.com/open-artifacts-ai/open-artifacts/issues/409)) ([58dd2ac](https://github.com/open-artifacts-ai/open-artifacts/commit/58dd2ac9daf53a2a0dec505f2ef0a5844dfedc2c))
* **server:** report installId on /healthz for hosted installs (P1 6b) ([#410](https://github.com/open-artifacts-ai/open-artifacts/issues/410)) ([b993fee](https://github.com/open-artifacts-ai/open-artifacts/commit/b993feeeb13cb7eb85ec7689f853d2ddc2a68f86))
* **server:** RL_AUTH ratelimit binding for direct sign-in ([#385](https://github.com/open-artifacts-ai/open-artifacts/issues/385)) ([0ea22ce](https://github.com/open-artifacts-ai/open-artifacts/commit/0ea22ce82ea8a4e20ffd6c7f7286f8fee03f4b84))
* **spaces:** spaces schema, personal space per user (P3 T1) ([#408](https://github.com/open-artifacts-ai/open-artifacts/issues/408)) ([b67aa9b](https://github.com/open-artifacts-ai/open-artifacts/commit/b67aa9b31155974f5ca953ea0d86368d658fa869))


### Bug Fixes

* **demo:** heartbeat seats, adopted writes and visible errors in the real-time demos ([#413](https://github.com/open-artifacts-ai/open-artifacts/issues/413)) ([63d8061](https://github.com/open-artifacts-ai/open-artifacts/commit/63d8061fedc472f1d3a30e17feb7bc71e114c080))
* **setup:** run the full MCP selftest on CI upgrades ([#171](https://github.com/open-artifacts-ai/open-artifacts/issues/171)) ([#403](https://github.com/open-artifacts-ai/open-artifacts/issues/403)) ([f4e9862](https://github.com/open-artifacts-ai/open-artifacts/commit/f4e986249b14155a62b7124a707d7e3d1ea9d17a))

## [0.22.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.21.0...v0.22.0) (2026-10-21)


### Features

* **db:** identities, login_codes, users.session_epoch and status (0008, P2 T3) ([#368](https://github.com/open-artifacts-ai/open-artifacts/issues/368)) ([4eccd8e](https://github.com/open-artifacts-ai/open-artifacts/commit/4eccd8e3730972604ba2dd3bf418dd546be00a4a))
* **provision:** env-prefixed names and the foreign-resource guard ([#402](https://github.com/open-artifacts-ai/open-artifacts/issues/402)) ([c1ef1fe](https://github.com/open-artifacts-ai/open-artifacts/commit/c1ef1fe85d17325f2040b16930f8fd393f12d9e1))

## [0.21.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.20.0...v0.21.0) (2026-10-21)


### Features

* **provision:** user Worker bundle and upload metadata ([#391](https://github.com/open-artifacts-ai/open-artifacts/issues/391)) ([b78cb5c](https://github.com/open-artifacts-ai/open-artifacts/commit/b78cb5c81eee2b82958e867580c9a361288e743e))
* **server:** enforce route and tool policy before handlers (P3 T5) ([#374](https://github.com/open-artifacts-ai/open-artifacts/issues/374)) ([19c5de9](https://github.com/open-artifacts-ai/open-artifacts/commit/19c5de95a4d7c57b2ac3cd4f74830df986affb71))
* **viewer:** live version updates (option B: safe swap, otherwise the chip) ([#349](https://github.com/open-artifacts-ai/open-artifacts/issues/349)) ([00c9d44](https://github.com/open-artifacts-ai/open-artifacts/commit/00c9d44ff69a8bab05726ad9b3493163160a87da))

## [0.20.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.19.0...v0.20.0) (2026-10-21)


### Features

* **server:** authorize(action) over the decision table (P3 T3) ([#367](https://github.com/open-artifacts-ai/open-artifacts/issues/367)) ([92c35cc](https://github.com/open-artifacts-ai/open-artifacts/commit/92c35ccc108c555feee8d8fb06d9e39d6745ffc9))


### Bug Fixes

* **provision:** reserve auth, broker, login and sso slugs ([#397](https://github.com/open-artifacts-ai/open-artifacts/issues/397)) ([77707da](https://github.com/open-artifacts-ai/open-artifacts/commit/77707da5d4b7069b78b45c93881b9358b1491125))

## [0.19.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.18.0...v0.19.0) (2026-10-20)


### Features

* **auth:** direct sign-in config contract, domain parsing, HKDF keys (P2 T1) ([#366](https://github.com/open-artifacts-ai/open-artifacts/issues/366)) ([c7adf42](https://github.com/open-artifacts-ai/open-artifacts/commit/c7adf42ad2d9f1f16fa534d48450f202cefd7a20))
* **dashboard:** hosted P4 foundation (contract adapter, safeNext, error copy, reauth) ([#376](https://github.com/open-artifacts-ai/open-artifacts/issues/376)) ([e3b872e](https://github.com/open-artifacts-ai/open-artifacts/commit/e3b872e6e66b88eb7db0fdf9c856bbf297625984))
* **server:** central access decision table (P3 T2) ([#365](https://github.com/open-artifacts-ai/open-artifacts/issues/365)) ([7502394](https://github.com/open-artifacts-ai/open-artifacts/commit/750239415e28669e25646c6657703bf6380c2b58))
* **shared:** export HostedMockOptions from the mocks entry ([#377](https://github.com/open-artifacts-ai/open-artifacts/issues/377)) ([ef319cc](https://github.com/open-artifacts-ai/open-artifacts/commit/ef319cca72951c3445db880d7ef248ff623635b8))


### Bug Fixes

* **shared:** hosted contract follow-ups (move into publicLinks-off space, restrict_admin) ([#370](https://github.com/open-artifacts-ai/open-artifacts/issues/370)) ([d615aa4](https://github.com/open-artifacts-ai/open-artifacts/commit/d615aa46b0f20f97aca0065ebd9aa86891405b7e))

## [0.18.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.17.1...v0.18.0) (2026-10-20)


### Features

* **inventory:** read-only install list for the prod probe ([#358](https://github.com/open-artifacts-ai/open-artifacts/issues/358)) ([3525f8a](https://github.com/open-artifacts-ai/open-artifacts/commit/3525f8a7e324ce5a372c41bfb3a935f3c5a9ad0c))
* **provision:** install ids, names and the Provisioner interface ([#357](https://github.com/open-artifacts-ai/open-artifacts/issues/357)) ([915b156](https://github.com/open-artifacts-ai/open-artifacts/commit/915b15688c4fb6fe923f9dcad06bc56f0db85fe1))
* **shared:** hosted M1 contract (auth providers, spaces, roles, directory, mocks) ([#359](https://github.com/open-artifacts-ai/open-artifacts/issues/359)) ([4271a12](https://github.com/open-artifacts-ai/open-artifacts/commit/4271a1258743d0669cdb677bc1a39c9732622390))
* **viewer:** in-artifact links to /a/&lt;id&gt; navigate the viewer ([#346](https://github.com/open-artifacts-ai/open-artifacts/issues/346)) ([ca6f940](https://github.com/open-artifacts-ai/open-artifacts/commit/ca6f9405f608d7a1104edcefe067691511969e80))


### Bug Fixes

* **server:** redact URLs, tokens and emails from logs ([#356](https://github.com/open-artifacts-ai/open-artifacts/issues/356)) ([cd4607a](https://github.com/open-artifacts-ai/open-artifacts/commit/cd4607a7912fc0eb689e5a9b3a3f7211e7125acf))
* **server:** separate anonymous data-socket pool, IPv6 /56 keys ([#347](https://github.com/open-artifacts-ai/open-artifacts/issues/347)) ([2948f63](https://github.com/open-artifacts-ai/open-artifacts/commit/2948f63bf70f57abc25c38517b8c1e91c83f318e))
* **smoke:** warm up staging and allow network-scale timeouts ([#360](https://github.com/open-artifacts-ai/open-artifacts/issues/360)) ([792915f](https://github.com/open-artifacts-ai/open-artifacts/commit/792915f28573cc866c5f4ead1d9b5529baf18ed0))

## [0.17.1](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.17.0...v0.17.1) (2026-10-20)


### Bug Fixes

* **smoke:** accept Cloudflare's weak /skill.md ETag; version-proof tool count test ([#353](https://github.com/open-artifacts-ai/open-artifacts/issues/353)) ([851b3ad](https://github.com/open-artifacts-ai/open-artifacts/commit/851b3ad998b834ded059921d2684cc6442808044))

## [0.17.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.16.0...v0.17.0) (2026-10-20)


### Features

* **runtime:** same-instance /a/ links navigate the viewer (oa:navigate) ([#345](https://github.com/open-artifacts-ai/open-artifacts/issues/345)) ([481a907](https://github.com/open-artifacts-ai/open-artifacts/commit/481a9072ab87caa3b9c69b53820ff4af6f156115))

## [0.16.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.15.0...v0.16.0) (2026-10-20)


### Features

* **runtime:** post oa:interacted once on first user interaction ([#341](https://github.com/open-artifacts-ai/open-artifacts/issues/341)) ([ab14aea](https://github.com/open-artifacts-ai/open-artifacts/commit/ab14aea8ca411b9f463e42b56ddb6f1cdc6b6b04))
* **server:** artifact events socket (live version updates) ([#343](https://github.com/open-artifacts-ai/open-artifacts/issues/343)) ([4d26d34](https://github.com/open-artifacts-ai/open-artifacts/commit/4d26d3433a4a884a4e53062b8556af1c35a54d1b))

## [0.15.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.14.0...v0.15.0) (2026-10-20)


### Features

* **demo:** real-time demo artifacts (poll, tic-tac-toe) and publish manifest ([#305](https://github.com/open-artifacts-ai/open-artifacts/issues/305)) ([c52a5bc](https://github.com/open-artifacts-ai/open-artifacts/commit/c52a5bcad7a1e36330838bbc11c345550b8cbf1b))

## [0.14.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.13.0...v0.14.0) (2026-10-20)


### Features

* **content:** new-tab links escape the sandbox; no top navigation ([#313](https://github.com/open-artifacts-ai/open-artifacts/issues/313)) ([872674c](https://github.com/open-artifacts-ai/open-artifacts/commit/872674c0235ede6b46be1b83f45f55334ba25252))
* **dashboard:** artifact popups escape the sandbox (fixes blank /a/&lt;id&gt; P0; needs user yes) ([#311](https://github.com/open-artifacts-ai/open-artifacts/issues/311)) ([cc2297d](https://github.com/open-artifacts-ai/open-artifacts/commit/cc2297d6d55c001758778edda5d1aa050174634d))

## [0.13.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.12.0...v0.13.0) (2026-10-20)


### Features

* **server:** anonymous id tokens carry issued-at and renew after 30 days ([#334](https://github.com/open-artifacts-ai/open-artifacts/issues/334)) ([df8d6c3](https://github.com/open-artifacts-ai/open-artifacts/commit/df8d6c350b301a612c7326a36f317b6af60e318a))
* **setup:** EMBED_ALLOW_SAME_SITE tunable ([#333](https://github.com/open-artifacts-ai/open-artifacts/issues/333)) ([e03b94a](https://github.com/open-artifacts-ai/open-artifacts/commit/e03b94a9e1cbc336fd89b55465844b2f30abba6b))


### Performance Improvements

* **server:** fewer D1 rows per publish ([#248](https://github.com/open-artifacts-ai/open-artifacts/issues/248)) ([#335](https://github.com/open-artifacts-ai/open-artifacts/issues/335)) ([24b477a](https://github.com/open-artifacts-ai/open-artifacts/commit/24b477a453c0f7b74168d5ccd4009a2287bf77fe))

## [0.12.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.11.0...v0.12.0) (2026-10-20)


### Features

* **server:** EMBED_ORIGINS lets /a/:id/full be framed by listed origins ([#295](https://github.com/open-artifacts-ai/open-artifacts/issues/295)) ([f3e472d](https://github.com/open-artifacts-ai/open-artifacts/commit/f3e472d5710f9d093ccdd323797070476cdaf70c))

## [0.11.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.10.0...v0.11.0) (2026-10-20)


### ⚠ BREAKING CHANGES

* **server:** get_artifact's downloadUrl is now a signed attachment URL that expires after 10 minutes (public artifacts used to get a non-expiring /p/ URL). Don't store it; call get_artifact again to get a fresh one.

### Features

* **server:** the content host never renders top-level; raw view removed ([#292](https://github.com/open-artifacts-ai/open-artifacts/issues/292)) ([#294](https://github.com/open-artifacts-ai/open-artifacts/issues/294)) ([771e16c](https://github.com/open-artifacts-ai/open-artifacts/commit/771e16cdc5a6dcae851f4132b9d4a92215faf90e))

## [0.10.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.9.0...v0.10.0) (2026-10-20)


### Features

* **dashboard:** framed /full runs anonymously (embed mode, gates [#295](https://github.com/open-artifacts-ai/open-artifacts/issues/295)) ([#321](https://github.com/open-artifacts-ai/open-artifacts/issues/321)) ([8c13e7d](https://github.com/open-artifacts-ai/open-artifacts/commit/8c13e7da8ed59218ef71739bf4334b7372e4791c))
* **viewer:** renavigation notice for live-data artifacts ([#326](https://github.com/open-artifacts-ai/open-artifacts/issues/326)) ([e4dfac3](https://github.com/open-artifacts-ai/open-artifacts/commit/e4dfac3821ef7db7cd9f2ba924c4a1bad2134999))

## [0.9.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.8.0...v0.9.0) (2026-10-20)


### Features

* **dashboard:** file-based token snippets in Settings → Agents ([#322](https://github.com/open-artifacts-ai/open-artifacts/issues/322)) ([d3ea8e6](https://github.com/open-artifacts-ai/open-artifacts/commit/d3ea8e6cfecf2b21ec3c26ad8587baaf05ba8864))
* **runtime:** per-load nonce on every bridge message ([#306](https://github.com/open-artifacts-ai/open-artifacts/issues/306)) ([944e934](https://github.com/open-artifacts-ai/open-artifacts/commit/944e934d0bac65482dff84dcfc80c7d4970fe7b7))
* **server:** per-instance overrides for live-data limits ([#303](https://github.com/open-artifacts-ai/open-artifacts/issues/303)) ([e48e179](https://github.com/open-artifacts-ai/open-artifacts/commit/e48e1796bfc05db270bd28df775ea21898ad4731))

## [0.8.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.7.0...v0.8.0) (2026-10-20)


### Features

* **demo-ops:** live activity feed for the demo dashboard ([#320](https://github.com/open-artifacts-ai/open-artifacts/issues/320)) ([6f419c7](https://github.com/open-artifacts-ai/open-artifacts/commit/6f419c717b7ce1d68d52e9744db42b74e4012005))

## [0.7.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.6.0...v0.7.0) (2026-10-20)


### Features

* **dashboard:** chromeless full-screen view at /a/&lt;id&gt;/full; remove Open raw ([#290](https://github.com/open-artifacts-ai/open-artifacts/issues/290)) ([#296](https://github.com/open-artifacts-ai/open-artifacts/issues/296)) ([b3d4bf3](https://github.com/open-artifacts-ai/open-artifacts/commit/b3d4bf3a60d75bf14882a5490bc1c904759f35b9))
* **dashboard:** Update available, sidebar chip and Version card (admins) ([#255](https://github.com/open-artifacts-ai/open-artifacts/issues/255)) ([8bca53b](https://github.com/open-artifacts-ai/open-artifacts/commit/8bca53bf6e1b749beee6a7fcc8d735226a8f7728))
* **demo-ops:** per-minute activity aggregator for the demo dashboard ([#310](https://github.com/open-artifacts-ai/open-artifacts/issues/310)) ([4be84ed](https://github.com/open-artifacts-ai/open-artifacts/commit/4be84ed203035d48ac1f2642cf50246f21baa054))
* **setup:** --var NAME=value keeps tunable Worker vars across deploys ([#315](https://github.com/open-artifacts-ai/open-artifacts/issues/315)) ([e657cd8](https://github.com/open-artifacts-ai/open-artifacts/commit/e657cd8b3811f86676243552708be0d0ea6f7137))


### Bug Fixes

* **setup:** --upgrade tolerates an Access API outage ([#317](https://github.com/open-artifacts-ai/open-artifacts/issues/317)) ([#318](https://github.com/open-artifacts-ai/open-artifacts/issues/318)) ([329fa7d](https://github.com/open-artifacts-ai/open-artifacts/commit/329fa7d701c9686bc42bdc62587c240e2a3de7ea))

## [0.6.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.5.0...v0.6.0) (2026-10-20)


### Features

* **dashboard:** Tailwind preflight on; drop the no-preflight workarounds ([#286](https://github.com/open-artifacts-ai/open-artifacts/issues/286)) ([48cc8f9](https://github.com/open-artifacts-ai/open-artifacts/commit/48cc8f91b025c883a44b7c2c255564b1c711136c))
* **server:** daily latest-release check for admins ([#250](https://github.com/open-artifacts-ai/open-artifacts/issues/250)) ([397c23b](https://github.com/open-artifacts-ai/open-artifacts/commit/397c23bef6015e66de4ffcffed55ad8b445e6a89))
* **server:** owner-only atomic data reset for an artifact ([#298](https://github.com/open-artifacts-ai/open-artifacts/issues/298)) ([7eef38a](https://github.com/open-artifacts-ai/open-artifacts/commit/7eef38ae6dd93cf4bf488edd62acf9fcbe1605f4))
* **server:** per-instance /skill.md generated from the MCP tool defs ([#251](https://github.com/open-artifacts-ai/open-artifacts/issues/251)) ([e9e0efb](https://github.com/open-artifacts-ai/open-artifacts/commit/e9e0efbc370fb98c65812ef34f463babec53b7c5))
* **setup:** skip a deploy when nothing changed ([#25](https://github.com/open-artifacts-ai/open-artifacts/issues/25)) ([#275](https://github.com/open-artifacts-ai/open-artifacts/issues/275)) ([2631b05](https://github.com/open-artifacts-ai/open-artifacts/commit/2631b05a35d9781d2f3eb792b8b77f3e9aaf33bd))


### Bug Fixes

* **runtime:** reject with no_shell outside the viewer ([#288](https://github.com/open-artifacts-ai/open-artifacts/issues/288)) ([#293](https://github.com/open-artifacts-ai/open-artifacts/issues/293)) ([16371a9](https://github.com/open-artifacts-ai/open-artifacts/commit/16371a991c3857da508f9f1a4a0592d7f3901ee0))

## [0.5.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.4.0...v0.5.0) (2026-10-20)


### Features

* **dashboard:** Usage on @oa/ui/shadcn (migration area 6) ([#243](https://github.com/open-artifacts-ai/open-artifacts/issues/243)) ([4d81432](https://github.com/open-artifacts-ai/open-artifacts/commit/4d814325db01a115974e40749c2fc302107c1c60))
* **dashboard:** Usage on Workers Paid ([#279](https://github.com/open-artifacts-ai/open-artifacts/issues/279)) ([#281](https://github.com/open-artifacts-ai/open-artifacts/issues/281)) ([0d53580](https://github.com/open-artifacts-ai/open-artifacts/commit/0d53580d7b9da3328ab8688ac33d13d98143aab8))
* **landing:** multiplayer artifacts section ([#280](https://github.com/open-artifacts-ai/open-artifacts/issues/280)) ([565587a](https://github.com/open-artifacts-ai/open-artifacts/commit/565587a64a3790ac82f2d12742bc4664f97a7ec5))
* **setup:** record the previous Worker version and add --rollback ([#266](https://github.com/open-artifacts-ai/open-artifacts/issues/266)) ([a22855b](https://github.com/open-artifacts-ai/open-artifacts/commit/a22855b01ac29b41efd3041aa768fc5acda0caae))


### Bug Fixes

* **dashboard:** Share sends one request per action; Modal drops its surface override ([#262](https://github.com/open-artifacts-ai/open-artifacts/issues/262)) ([f066c1d](https://github.com/open-artifacts-ai/open-artifacts/commit/f066c1dc0dafbbd7db9df259132e5cd4f36e4a57))
* **e2e:** anon write-limit step can't straddle the limiter window ([#285](https://github.com/open-artifacts-ai/open-artifacts/issues/285)) ([2e76ef6](https://github.com/open-artifacts-ai/open-artifacts/commit/2e76ef6fc03ba3a09d30e89ca89a0c6364a5d906))
* **server:** usage limits follow the plan ([#279](https://github.com/open-artifacts-ai/open-artifacts/issues/279)) ([#284](https://github.com/open-artifacts-ai/open-artifacts/issues/284)) ([fff37be](https://github.com/open-artifacts-ai/open-artifacts/commit/fff37be06a8367d5f4c278b96928ed6db6d00f7f))
* **setup:** --yes-paid silences free-plan warnings and turns thumbnails on ([#7](https://github.com/open-artifacts-ai/open-artifacts/issues/7), [#20](https://github.com/open-artifacts-ai/open-artifacts/issues/20)) ([#270](https://github.com/open-artifacts-ai/open-artifacts/issues/270)) ([83cee5a](https://github.com/open-artifacts-ai/open-artifacts/commit/83cee5a27c16dbb8d77bf904a483e93cbab09487))
* **ui:** 16px dialog titles to match the Studio type scale ([#234](https://github.com/open-artifacts-ai/open-artifacts/issues/234)) ([6cdf96d](https://github.com/open-artifacts-ai/open-artifacts/commit/6cdf96d3a48181d2340d61f4e35b04599a7414cd))

## [0.4.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.3.0...v0.4.0) (2026-10-20)


### Features

* **dashboard:** artifact detail chrome on @oa/ui/shadcn (migration area 4) ([#244](https://github.com/open-artifacts-ai/open-artifacts/issues/244)) ([23aef70](https://github.com/open-artifacts-ai/open-artifacts/commit/23aef70d601a63aecb9054e78777b0ec6add151d))
* **dashboard:** invite and share copy says when we email ([#167](https://github.com/open-artifacts-ai/open-artifacts/issues/167)) ([#237](https://github.com/open-artifacts-ai/open-artifacts/issues/237)) ([9034b56](https://github.com/open-artifacts-ai/open-artifacts/commit/9034b5648b42a15a7ad831f97fc11ff005cbbaf1))
* **dashboard:** Library and search on @oa/ui/shadcn (migration area 3) ([#242](https://github.com/open-artifacts-ai/open-artifacts/issues/242)) ([16cd99f](https://github.com/open-artifacts-ai/open-artifacts/commit/16cd99f30e95dd55256a5841396e2f18577a3673))
* **dashboard:** Settings on @oa/ui/shadcn (migration area 2) ([#241](https://github.com/open-artifacts-ai/open-artifacts/issues/241)) ([db87aa9](https://github.com/open-artifacts-ai/open-artifacts/commit/db87aa9e6529ffa0b5614e16857755c6e8beb907))
* **dashboard:** share and invite dialogs, CopyLink and Sonner toasts on @oa/ui/shadcn (migration area 5) ([#249](https://github.com/open-artifacts-ai/open-artifacts/issues/249)) ([8be9ce7](https://github.com/open-artifacts-ai/open-artifacts/commit/8be9ce7119025c32956604458fa2ac24ec2f4b54))
* **dashboard:** sidebar B (Inset) on the shadcn Sidebar ([#232](https://github.com/open-artifacts-ai/open-artifacts/issues/232)) ([6adf735](https://github.com/open-artifacts-ai/open-artifacts/commit/6adf7352a31689b2647be8ea8b39876d0312c1b5))
* **dashboard:** sign-in split brand panel ([#233](https://github.com/open-artifacts-ai/open-artifacts/issues/233)) ([55963f1](https://github.com/open-artifacts-ai/open-artifacts/commit/55963f178fcb1b3d127f30a3df9f1139de0fd7b3))
* **landing:** live desk hero and tighter page rhythm ([#228](https://github.com/open-artifacts-ai/open-artifacts/issues/228)) ([487f7c9](https://github.com/open-artifacts-ai/open-artifacts/commit/487f7c98a18be1cf8357f4583d4aeb755f6ff09d))
* **server:** /healthz reports the instance version ([#247](https://github.com/open-artifacts-ai/open-artifacts/issues/247)) ([5383b71](https://github.com/open-artifacts-ai/open-artifacts/commit/5383b7152a5267ab788b26d19d33dded4b4c511c))
* **shared:** Me.instance.emailEnabled ([#167](https://github.com/open-artifacts-ai/open-artifacts/issues/167)) ([#236](https://github.com/open-artifacts-ai/open-artifacts/issues/236)) ([b66f858](https://github.com/open-artifacts-ai/open-artifacts/commit/b66f858a38495c8a5bc8a4a3d87d26a2e3cc80b3))
* **ui:** export toast() and set Studio Toaster defaults ([#245](https://github.com/open-artifacts-ai/open-artifacts/issues/245)) ([97c72c5](https://github.com/open-artifacts-ai/open-artifacts/commit/97c72c5844cb98b3c19b19520313677d640a4e9f))
* **ui:** shadcn Popover ([#254](https://github.com/open-artifacts-ai/open-artifacts/issues/254)) ([5baf9b9](https://github.com/open-artifacts-ai/open-artifacts/commit/5baf9b929adc6219f3ae5c5628ce7b6a51dd0851))


### Bug Fixes

* **dashboard:** invite form sends once on a fast double Enter ([#252](https://github.com/open-artifacts-ai/open-artifacts/issues/252)) ([5913106](https://github.com/open-artifacts-ai/open-artifacts/commit/59131065be813ee266b87a405edb43391e4bc226))
* **dashboard:** one request per submit for Profile, display name, Details and restore ([#257](https://github.com/open-artifacts-ai/open-artifacts/issues/257)) ([b9b6a5e](https://github.com/open-artifacts-ai/open-artifacts/commit/b9b6a5e5e1045cdd1e38ede97dd5448fa104b7a6))
* **mcp:** 401s explain a missing or empty bearer token ([#261](https://github.com/open-artifacts-ai/open-artifacts/issues/261)) ([0eeb439](https://github.com/open-artifacts-ai/open-artifacts/commit/0eeb4399374ba08b6d73c929b058473b4a48693c))
* **mcp:** instructions state the Free data-doc limit (256 KB), not 1 MB ([#246](https://github.com/open-artifacts-ai/open-artifacts/issues/246)) ([b7fdf1b](https://github.com/open-artifacts-ai/open-artifacts/commit/b7fdf1b1b6836e6174facd46ef637e52d52ecfee))
* **ui:** dialogs and sheets on the popover surface ([#256](https://github.com/open-artifacts-ai/open-artifacts/issues/256)) ([da9e697](https://github.com/open-artifacts-ai/open-artifacts/commit/da9e6979ee0bc5c434bbf923af5bf70683d7fd0d))


### Performance Improvements

* **server:** no thumbnail bookkeeping in alarms when the gate is off; alarm CPU guard and benches ([#223](https://github.com/open-artifacts-ai/open-artifacts/issues/223)) ([c0ce35b](https://github.com/open-artifacts-ai/open-artifacts/commit/c0ce35b00bb138f83cccf968d836d8ce1930c1e5))

## [0.3.0](https://github.com/open-artifacts-ai/open-artifacts/compare/v0.2.1...v0.3.0) (2026-10-19)


### ⚠ BREAKING CHANGES

* on Workers Free (PLAN unset or "free"), data docs and storage values drop from 1 MB to 256 KB, and /mcp request bodies over 320 KB are refused before parsing (HTTP 413, JSON-RPC error -32000). Paid (PLAN=paid) keeps 1 MB docs, with a 1 MB + 64 KB /mcp body cap. Publish large files through create_upload.

### Features

* CPU-limit and KV-write usage metrics, MCP CPU nudge ([#159](https://github.com/open-artifacts-ai/open-artifacts/issues/159)) ([065b2e0](https://github.com/open-artifacts-ai/open-artifacts/commit/065b2e067823671322896aaf72eb739366fd71f0))
* **dashboard:** CPU-limit (1102) banner, Usage CPU card and viewer notice ([#198](https://github.com/open-artifacts-ai/open-artifacts/issues/198)) ([3ca56e1](https://github.com/open-artifacts-ai/open-artifacts/commit/3ca56e1967e8870772096b51a1dab6e274ac8f70))
* **dashboard:** display-name dialog and Settings → Profile ([#215](https://github.com/open-artifacts-ai/open-artifacts/issues/215)) ([#219](https://github.com/open-artifacts-ai/open-artifacts/issues/219)) ([a8355e1](https://github.com/open-artifacts-ai/open-artifacts/commit/a8355e1507518f42c3545513d13368c3ce20c178))
* **dashboard:** remove human Upload version; agents publish new versions ([#194](https://github.com/open-artifacts-ai/open-artifacts/issues/194)) ([0c0545f](https://github.com/open-artifacts-ai/open-artifacts/commit/0c0545fd3923a53da121df3a3d70d81fdd5c77f2))
* **dashboard:** sign-in shows the instance name for visitors not signed in ([#162](https://github.com/open-artifacts-ai/open-artifacts/issues/162)) ([c2a6145](https://github.com/open-artifacts-ai/open-artifacts/commit/c2a6145575b40cecd68b476a45606ad97824d848))
* **dashboard:** versioned thumbnail uploads (?v=, 409 = up to date) ([#179](https://github.com/open-artifacts-ai/open-artifacts/issues/179)) ([e649d85](https://github.com/open-artifacts-ai/open-artifacts/commit/e649d8510a6521c8d8f4fbb6742a94d18dd7a482))
* **landing:** which Cloudflare plan (D7) ([#174](https://github.com/open-artifacts-ai/open-artifacts/issues/174)) ([4205992](https://github.com/open-artifacts-ai/open-artifacts/commit/4205992a99ac335d5722bd9f509f933717ea36d9))
* plan-aware data-doc limits and /mcp body cap ([#212](https://github.com/open-artifacts-ai/open-artifacts/issues/212)) ([3bd9bec](https://github.com/open-artifacts-ai/open-artifacts/commit/3bd9bec43c7e470a7b715f4ebf3eb67e8debaf47))
* **server:** invite and share emails via Cloudflare Email Service ([#167](https://github.com/open-artifacts-ai/open-artifacts/issues/167)) ([#177](https://github.com/open-artifacts-ai/open-artifacts/issues/177)) ([f2b16fe](https://github.com/open-artifacts-ai/open-artifacts/commit/f2b16fe90576c0186277fbf6d36f134f797a29d9))
* **server:** log email messageId and failure reason without PII ([#209](https://github.com/open-artifacts-ai/open-artifacts/issues/209)) ([1a4ee57](https://github.com/open-artifacts-ai/open-artifacts/commit/1a4ee57224e50aa76206f81c70ab760e115d7bb8))
* **server:** server-side thumbnails via Browser Run ([#157](https://github.com/open-artifacts-ai/open-artifacts/issues/157)) ([b11367d](https://github.com/open-artifacts-ai/open-artifacts/commit/b11367d6ca9cd2ab1f1b668c95b91ba96225428f))
* **setup:** --token-links and --token-page from one token table ([#207](https://github.com/open-artifacts-ai/open-artifacts/issues/207)) ([953f7f6](https://github.com/open-artifacts-ai/open-artifacts/commit/953f7f6bffcf64fac139e485d63495a18e03aab3))
* **setup:** render the PLAN var from the Cloudflare plan, with --plan override and a downgrade guard ([#216](https://github.com/open-artifacts-ai/open-artifacts/issues/216)) ([b4b1652](https://github.com/open-artifacts-ai/open-artifacts/commit/b4b1652106b37a94a1407eeaf6ef7b80507a6ea4))
* **setup:** Workers plan detection, team/solo, email sending domain step and send_email binding ([#180](https://github.com/open-artifacts-ai/open-artifacts/issues/180)) ([ea1af3b](https://github.com/open-artifacts-ai/open-artifacts/commit/ea1af3b2c462c873c87c2ef5c0309d9a5118b9b4))
* **ui:** Banner icon, optional title, compact and dismiss ([06d8754](https://github.com/open-artifacts-ai/open-artifacts/commit/06d875433d74d00b0ad65418b8b1c5358a826a35))
* **ui:** no-preflight shadcn entry for incremental migration ([#225](https://github.com/open-artifacts-ai/open-artifacts/issues/225)) ([4a5c670](https://github.com/open-artifacts-ai/open-artifacts/commit/4a5c670fd1831e603462fde6c1ea3e25f5b72be4))
* **ui:** shadcn core components (Button, Input, Label, Card, Badge, Avatar, Tooltip, Skeleton, Separator) ([#201](https://github.com/open-artifacts-ai/open-artifacts/issues/201)) ([9bd8dfd](https://github.com/open-artifacts-ai/open-artifacts/commit/9bd8dfd9a088543ca5e0044ae7de92c09fb1e072))
* **ui:** shadcn overlays (Select, Dialog, AlertDialog, DropdownMenu, Tabs, ToggleGroup, Table, ScrollArea, Sonner) ([#205](https://github.com/open-artifacts-ai/open-artifacts/issues/205)) ([ad11c7c](https://github.com/open-artifacts-ai/open-artifacts/commit/ad11c7cbec4bf70f95108cd6c9e3fc6e1f664ecc))
* **ui:** shadcn Sidebar (flush, off-canvas) with Framed Artifact brand ([#226](https://github.com/open-artifacts-ai/open-artifacts/issues/226)) ([407e531](https://github.com/open-artifacts-ai/open-artifacts/commit/407e53110de7bff4c84cd467106107ffaee91b74))
* **ui:** shadcn/ui foundation (Tailwind v4, theme mapped to Studio tokens) ([#190](https://github.com/open-artifacts-ai/open-artifacts/issues/190)) ([85bc0b3](https://github.com/open-artifacts-ai/open-artifacts/commit/85bc0b3f70903536842847c47e7a8ff967ba5f63))
* user display name ([#215](https://github.com/open-artifacts-ai/open-artifacts/issues/215)) ([#218](https://github.com/open-artifacts-ai/open-artifacts/issues/218)) ([22d9ff7](https://github.com/open-artifacts-ai/open-artifacts/commit/22d9ff719772b062b57bc28ec82900f957eefbf5))


### Bug Fixes

* **dashboard:** display-name follow-ups from Design's review of [#219](https://github.com/open-artifacts-ai/open-artifacts/issues/219) ([#229](https://github.com/open-artifacts-ai/open-artifacts/issues/229)) ([293e8e2](https://github.com/open-artifacts-ai/open-artifacts/commit/293e8e21993504b8801c1e3ff258ac4c62d97bfd))
* **dashboard:** favicon, apple-touch-icon and theme-color links ([#195](https://github.com/open-artifacts-ai/open-artifacts/issues/195)) ([e38e9a4](https://github.com/open-artifacts-ai/open-artifacts/commit/e38e9a4fac1150a28261f4affa5dee6ffb6666ec))
* **dashboard:** invites and shares show the link to send, not an email promise ([#170](https://github.com/open-artifacts-ai/open-artifacts/issues/170)) ([be8338e](https://github.com/open-artifacts-ai/open-artifacts/commit/be8338e6490cffa339492532bd53a4eae4994a93))
* **dashboard:** M2 review — snippet a11y, instance name in titles, demotion refresh ([#161](https://github.com/open-artifacts-ai/open-artifacts/issues/161)) ([fdc376b](https://github.com/open-artifacts-ai/open-artifacts/commit/fdc376bc7b695a2ce343b1161772eb6afea43ca4))
* **dashboard:** Settings → Agents spacing on shadcn primitives (P1) ([#222](https://github.com/open-artifacts-ai/open-artifacts/issues/222)) ([d2f8cb2](https://github.com/open-artifacts-ai/open-artifacts/commit/d2f8cb2ce50fa636017c92797b75791c65f7717b))
* **dashboard:** visibility confirmation layout in Share ([#193](https://github.com/open-artifacts-ai/open-artifacts/issues/193)) ([ac322a4](https://github.com/open-artifacts-ai/open-artifacts/commit/ac322a4ab0487a42e4acf709ea2b078c75b310fd))
* **e2e:** make the agent journey deterministic under parallel workers ([#185](https://github.com/open-artifacts-ai/open-artifacts/issues/185)) ([#200](https://github.com/open-artifacts-ai/open-artifacts/issues/200)) ([62ee196](https://github.com/open-artifacts-ai/open-artifacts/commit/62ee19635751aa74cfefe2abd96a8850f3927af2))
* **e2e:** usage smoke skips when analytics is unconfigured (staging red) ([#188](https://github.com/open-artifacts-ai/open-artifacts/issues/188)) ([d5e535b](https://github.com/open-artifacts-ai/open-artifacts/commit/d5e535b18acde04f45dfe42259b128f3144915cd))
* **email:** copy and deliverability fixes ([#213](https://github.com/open-artifacts-ai/open-artifacts/issues/213)) ([#214](https://github.com/open-artifacts-ai/open-artifacts/issues/214)) ([c6e92a9](https://github.com/open-artifacts-ai/open-artifacts/commit/c6e92a9b7003da21e6da3164c13cac984884ca74))
* **server:** favicon links on server-rendered pages ([#197](https://github.com/open-artifacts-ai/open-artifacts/issues/197)) ([d665d83](https://github.com/open-artifacts-ai/open-artifacts/commit/d665d831a29866a2625127083fb18619e2cf3cef))
* **smoke:** staging /healthz reports plan paid since [#212](https://github.com/open-artifacts-ai/open-artifacts/issues/212) ([#220](https://github.com/open-artifacts-ai/open-artifacts/issues/220)) ([cbead9f](https://github.com/open-artifacts-ai/open-artifacts/commit/cbead9f6e73a0bdc312a7f0fabf8dd7450ff3205))
* **ui:** border-box form controls ([7a097be](https://github.com/open-artifacts-ai/open-artifacts/commit/7a097be81ee7d9a02ab0b069c208bd7f7d6bd38c))
* **ui:** color-only transitions on Button and Tabs, left-aligned dialog header ([#227](https://github.com/open-artifacts-ai/open-artifacts/issues/227)) ([3c3cad1](https://github.com/open-artifacts-ai/open-artifacts/commit/3c3cad1bdab44463efd377ce8254f5aad10fff01))


### Performance Improvements

* **server:** raw CDP client for thumbnail captures (drop puppeteer) ([#192](https://github.com/open-artifacts-ai/open-artifacts/issues/192)) ([d6b4680](https://github.com/open-artifacts-ai/open-artifacts/commit/d6b4680b008114d92b9b878d4eb976c6c1350d39))

## [0.2.1](https://github.com/leourbina/open-artifacts/compare/v0.2.0...v0.2.1) (2026-10-19)


### Bug Fixes

* **setup:** selftest follows the markdown render shell to its entry file ([#165](https://github.com/leourbina/open-artifacts/issues/165)) ([b28e20e](https://github.com/leourbina/open-artifacts/commit/b28e20e9f37bda0e17dfda5247ce6924d2cf8b04))

## [0.2.0](https://github.com/leourbina/open-artifacts/compare/v0.1.0...v0.2.0) (2026-10-19)


### ⚠ BREAKING CHANGES

* **server:** 256 KB inline limit, async search indexing (C3) ([#126](https://github.com/leourbina/open-artifacts/issues/126))

### Features

* **dashboard:** card and row hover, focus and pressed states ([#136](https://github.com/leourbina/open-artifacts/issues/136)) ([c30f838](https://github.com/leourbina/open-artifacts/commit/c30f838971e49e41bdf170db328df6f7ad832b05))
* **dashboard:** send db.resync on every subscription open (C4) ([#128](https://github.com/leourbina/open-artifacts/issues/128)) ([686132e](https://github.com/leourbina/open-artifacts/commit/686132e63dab757d94b5122e9f4f643a1dddfb53))
* **dashboard:** settings agents — MCP snippets, OAuth clients, tokens (FE9) ([#116](https://github.com/leourbina/open-artifacts/issues/116)) ([6a81ed5](https://github.com/leourbina/open-artifacts/commit/6a81ed56768ef33cb0439dde71aadffcab858eba))
* **dashboard:** settings instance and usage (FE10) ([#121](https://github.com/leourbina/open-artifacts/issues/121)) ([5d1662b](https://github.com/leourbina/open-artifacts/commit/5d1662b1a2e4975fde6b086cb84195d4bfde0cc8))
* **dashboard:** thumbnails and PDF text pipeline (FE11) ([#124](https://github.com/leourbina/open-artifacts/issues/124)) ([cfe8b03](https://github.com/leourbina/open-artifacts/commit/cfe8b0380913ecd04f33cdcbd403ae73100983b9))
* **landing:** product-led layout with agent-first copy (D7) ([49df286](https://github.com/leourbina/open-artifacts/commit/49df2865b7aaad6afba7b21c418a7129e1b25712))
* **runtime:** db.resync event after reconnect (C4) ([#125](https://github.com/leourbina/open-artifacts/issues/125)) ([03c7aa8](https://github.com/leourbina/open-artifacts/commit/03c7aa812a9f748c9658e8bffaa1a3888690cb70))
* **server:** 256 KB inline limit, async search indexing (C3) ([#126](https://github.com/leourbina/open-artifacts/issues/126)) ([4a9ae0f](https://github.com/leourbina/open-artifacts/commit/4a9ae0f0633da9e319e2bd528e5b9063d98e88cd))
* **server:** expose instance name to the SPA shell via meta tag ([#158](https://github.com/leourbina/open-artifacts/issues/158)) ([7079868](https://github.com/leourbina/open-artifacts/commit/7079868c8abaa5e061789ca9d8654db9d979aaaf))
* **server:** MCP server, tools and PAT routing (B14-1) ([#95](https://github.com/leourbina/open-artifacts/issues/95)) ([75a8263](https://github.com/leourbina/open-artifacts/commit/75a8263484192bca5cb443aad525163065893cdb))
* **server:** OAuth provider, consent page and oauth-clients routes (B14-2) ([#97](https://github.com/leourbina/open-artifacts/issues/97)) ([970d5e2](https://github.com/leourbina/open-artifacts/commit/970d5e2787a9c9041de13e876b54e5bc6da33a29))
* **setup:** --ci mode never prints the owner token and revokes it after selftest (B16-7) ([#137](https://github.com/leourbina/open-artifacts/issues/137)) ([8e6ae6f](https://github.com/leourbina/open-artifacts/commit/8e6ae6f0e18854e082adc721655f8e8f99ad9fe4))
* **setup:** optional BROWSER binding (Browser Run), default on; --no-browser opt-out ([#154](https://github.com/leourbina/open-artifacts/issues/154)) ([1b5b6cd](https://github.com/leourbina/open-artifacts/commit/1b5b6cdd247d3d70fa85395054ac801c989e73be))
* **setup:** rebuild state from Cloudflare by name; --check read-only mode (B16-5) ([#111](https://github.com/leourbina/open-artifacts/issues/111)) ([7d233f1](https://github.com/leourbina/open-artifacts/commit/7d233f1551a8e71c895990ffd72eaaed9b5e2262))


### Bug Fixes

* **ci:** checkout before release-pr-dispatch; guard scripts/ use without checkout ([#142](https://github.com/leourbina/open-artifacts/issues/142)) ([9409524](https://github.com/leourbina/open-artifacts/commit/9409524860050ec207284da45405f9d8acb2cc52))
* **dashboard:** agent snippets never embed the token ([#148](https://github.com/leourbina/open-artifacts/issues/148)) ([#150](https://github.com/leourbina/open-artifacts/issues/150)) ([2ea0fd1](https://github.com/leourbina/open-artifacts/commit/2ea0fd163965183fa18cfdb308ac6564f0158f2a))
* **dashboard:** deterministic usage date and e2e abort handling ([#147](https://github.com/leourbina/open-artifacts/issues/147)) ([5a2f387](https://github.com/leourbina/open-artifacts/commit/5a2f38766f7b697d85643c957c2fdad8e56a611b))
* **dashboard:** whole library card and row open the artifact ([#133](https://github.com/leourbina/open-artifacts/issues/133)) ([2e3469e](https://github.com/leourbina/open-artifacts/commit/2e3469eeaa044743a52820826f3ac8c2709a9a0d))
* **server:** key /oauth/token rate limit on the authenticated client ([#149](https://github.com/leourbina/open-artifacts/issues/149)) ([#151](https://github.com/leourbina/open-artifacts/issues/151)) ([c54c7ce](https://github.com/leourbina/open-artifacts/commit/c54c7ce802e181b9a151f998b6d69cbec4074748))
* **server:** M2 review fixes (sockets, privacy, quotas, MCP parity) ([#119](https://github.com/leourbina/open-artifacts/issues/119)) ([4161daa](https://github.com/leourbina/open-artifacts/commit/4161daa8f2efeec7d1017294900ea3d7b3d2cc4d))
* **setup:** agent-config follow-ups (OpenCode oauth:false, unset token, guidance) ([#105](https://github.com/leourbina/open-artifacts/issues/105)) ([0615472](https://github.com/leourbina/open-artifacts/commit/061547274ce92d7870eb4d6b6b027ee820df54a9))
* **setup:** agent-config never embeds the token ([#98](https://github.com/leourbina/open-artifacts/issues/98)) ([43dba90](https://github.com/leourbina/open-artifacts/commit/43dba905edd628415b6fc2c3dd36acf965d5fb3b))
* **setup:** owner token revokes prior setup PATs, respects the cap, demotes a replaced owner (B16-6) ([#117](https://github.com/leourbina/open-artifacts/issues/117)) ([855f646](https://github.com/leourbina/open-artifacts/commit/855f6467179bfd3b397e521ca05235dc560edb8e))
* **ui,render:** control border contrast and render error style ([19223b2](https://github.com/leourbina/open-artifacts/commit/19223b2c969bb78987fcafa55a704ecd4b0ada1f))


### Performance Improvements

* **server:** 10 s index debounce, 64 KB index input ([#145](https://github.com/leourbina/open-artifacts/issues/145)) ([09764d0](https://github.com/leourbina/open-artifacts/commit/09764d09c1b82dc5ac1952f5b5a1e09eb7908b6f))
* **server:** cut per-request CPU on publish and list ([#120](https://github.com/leourbina/open-artifacts/issues/120)) ([bfbea08](https://github.com/leourbina/open-artifacts/commit/bfbea08eb948d8239c61d65ec1140502d8b56cb5))
* **server:** eager isolate init, 128 KB index cap ([#134](https://github.com/leourbina/open-artifacts/issues/134)) ([debd746](https://github.com/leourbina/open-artifacts/commit/debd746969a2658a07224016d5fa268e783b2a62))
* **server:** leaner request path and publish allocations ([#141](https://github.com/leourbina/open-artifacts/issues/141)) ([c5dda24](https://github.com/leourbina/open-artifacts/commit/c5dda24ece98a83a40e10518eddeb84c6e0b1156))

## 0.1.0 (2026-10-18)


### ⚠ BREAKING CHANGES

* **server:** __Host- session cookie ([#82](https://github.com/leourbina/open-artifacts/issues/82))
* **shared:** nullable UserRef.email, paged versions, StorageSetBody (contract C1) ([#42](https://github.com/leourbina/open-artifacts/issues/42))

### Features

* **brand:** logo and favicons (D6) ([dcefb8c](https://github.com/leourbina/open-artifacts/commit/dcefb8cdc491e3329c3c63da21392cbc6e7afd06))
* **dashboard:** app scaffold, API client, routing (FE1) ([#26](https://github.com/leourbina/open-artifacts/issues/26)) ([3f5e2eb](https://github.com/leourbina/open-artifacts/commit/3f5e2eb19af6acff01d1870ffc53871f82eccb07))
* **dashboard:** auth state, layout, edge pages, quota banner (FE2) ([#37](https://github.com/leourbina/open-artifacts/issues/37)) ([b77dec6](https://github.com/leourbina/open-artifacts/commit/b77dec6e5482ed580d6cb22c591eccf589c095a4))
* **dashboard:** drag-and-drop upload (FE7) ([#87](https://github.com/leourbina/open-artifacts/issues/87)) ([72f6c6d](https://github.com/leourbina/open-artifacts/commit/72f6c6da914a2d421dad901c3c8c70bff034270d))
* **dashboard:** library list, grid, scopes, filters (FE3-2) ([#53](https://github.com/leourbina/open-artifacts/issues/53)) ([85a3a13](https://github.com/leourbina/open-artifacts/commit/85a3a13efc9641a6591322471cd4180cdbd2e086))
* **dashboard:** postMessage bridge and signed content URLs (FE4-1) ([#56](https://github.com/leourbina/open-artifacts/issues/56)) ([6777048](https://github.com/leourbina/open-artifacts/commit/677704840c12264a03563eeb95efa8d19d5bbf80))
* **dashboard:** search box, search results, snippet highlighting (FE3-1) ([#52](https://github.com/leourbina/open-artifacts/issues/52)) ([6402041](https://github.com/leourbina/open-artifacts/commit/6402041206b3491d28fd620ce691167bba78840d))
* **dashboard:** settings members (FE8) ([#88](https://github.com/leourbina/open-artifacts/issues/88)) ([920cecc](https://github.com/leourbina/open-artifacts/commit/920cecc9668ddc7b01a113c62f49e4f9a70a59d6))
* **dashboard:** share panel and details (FE6) ([#86](https://github.com/leourbina/open-artifacts/issues/86)) ([74715d9](https://github.com/leourbina/open-artifacts/commit/74715d97a7f8057df23a47c1ece2a73832f59495))
* **dashboard:** versions panel and diff (FE5) ([#65](https://github.com/leourbina/open-artifacts/issues/65)) ([d8f40e6](https://github.com/leourbina/open-artifacts/commit/d8f40e6a2375baaa3a2dd2a0e6f9947fd0003f53))
* **dashboard:** viewer shell and title bar (FE4-2) ([#61](https://github.com/leourbina/open-artifacts/issues/61)) ([4a7ed61](https://github.com/leourbina/open-artifacts/commit/4a7ed612de82b2499a598f8ef6bb7532433f9fcb))
* **landing:** D6 logo (D7) ([5417ad2](https://github.com/leourbina/open-artifacts/commit/5417ad2fcc4c740001b96aa768619bff971e05c0))
* **landing:** docs and llms.txt (D7) ([20f945c](https://github.com/leourbina/open-artifacts/commit/20f945c89ed4736499c337bb654f2a30ba4d9d68))
* **landing:** site and landing page (D7) ([f012c71](https://github.com/leourbina/open-artifacts/commit/f012c71c193bc577eda6dd473b847278a2300c04))
* **render:** markdown, code and pdf renderers (B11) ([#69](https://github.com/leourbina/open-artifacts/issues/69)) ([63283d9](https://github.com/leourbina/open-artifacts/commit/63283d9a5c25302043731954448e43e0e34bb9b5))
* **render:** reading themes (D5) ([ba34a2a](https://github.com/leourbina/open-artifacts/commit/ba34a2a07a1f5119aef12e8519ce5e0925154525))
* **runtime:** data routes, subscribe, anon rate limit, SDK (B13) ([#89](https://github.com/leourbina/open-artifacts/issues/89)) ([ecd9be2](https://github.com/leourbina/open-artifacts/commit/ecd9be230b32fa17071aba2e948ec78283a10480))
* **server:** Access OIDC login, dev login, users (B4) ([#31](https://github.com/leourbina/open-artifacts/issues/31)) ([93fb1e9](https://github.com/leourbina/open-artifacts/commit/93fb1e91bee9f2cf41d7842175ddb577fa419d3f))
* **server:** artifact read, list, versions, restore, purge (B7) ([#45](https://github.com/leourbina/open-artifacts/issues/45)) ([2a1b71b](https://github.com/leourbina/open-artifacts/commit/2a1b71bffece9341e994b74b3167dffa6e9fca51))
* **server:** artifact sharing (B9) ([#55](https://github.com/leourbina/open-artifacts/issues/55)) ([27d901e](https://github.com/leourbina/open-artifacts/commit/27d901e7b87bcb88a6d8cb377f52b58c136392e6))
* **server:** ArtifactRuntime durable object (B12) ([#80](https://github.com/leourbina/open-artifacts/issues/80)) ([f10228b](https://github.com/leourbina/open-artifacts/commit/f10228b2310440e25410f8096cb00c3be5ef536d))
* **server:** authorization, members, settings, CSRF (B5) ([#34](https://github.com/leourbina/open-artifacts/issues/34)) ([6ecb939](https://github.com/leourbina/open-artifacts/commit/6ecb93915d324d2273ecdd5684e5921b3be5ba06))
* **server:** content host, signed paths, sandbox, runtime injection (B10) ([#64](https://github.com/leourbina/open-artifacts/issues/64)) ([78bcc7c](https://github.com/leourbina/open-artifacts/commit/78bcc7cd7d5aaa707f87452493eb52e33d98e7ce))
* **server:** crypto utils, sessions, PATs (B3) ([#29](https://github.com/leourbina/open-artifacts/issues/29)) ([47877de](https://github.com/leourbina/open-artifacts/commit/47877de4039c45d2985983384003e0dc3923f138))
* **server:** D1 schema and migrations (B2) ([#27](https://github.com/leourbina/open-artifacts/issues/27)) ([8ec76f6](https://github.com/leourbina/open-artifacts/commit/8ec76f6081ad543521c128e39fe5fafb566c1746))
* **server:** full-text search and text extraction (B8) ([#57](https://github.com/leourbina/open-artifacts/issues/57)) ([7e2d00a](https://github.com/leourbina/open-artifacts/commit/7e2d00a44add21845c1fc02b5739531688639d1d))
* **server:** race-safe publish, manifests, uploads (B6) ([#36](https://github.com/leourbina/open-artifacts/issues/36)) ([b7f68ea](https://github.com/leourbina/open-artifacts/commit/b7f68ea2f553d0b9fc324b3d5ab2e340bb4b9cac))
* **server:** tokens, OG shell, thumbnails, usage (B15) ([#93](https://github.com/leourbina/open-artifacts/issues/93)) ([3959b27](https://github.com/leourbina/open-artifacts/commit/3959b27ee1520852e925ef2512c9705e8e4091cf))
* **server:** worker skeleton, env, errors, security headers (B1) ([#25](https://github.com/leourbina/open-artifacts/issues/25)) ([8f8fa5f](https://github.com/leourbina/open-artifacts/commit/8f8fa5fa8a69435d672c71893053073d6ff302c9))
* **setup:** access and secrets steps (B16-2) ([#59](https://github.com/leourbina/open-artifacts/issues/59)) ([cf8f7e3](https://github.com/leourbina/open-artifacts/commit/cf8f7e3977abd65f985b788b7c7f810e78933150))
* **setup:** CLI framework, state, Cloudflare client (B16-1a) ([#50](https://github.com/leourbina/open-artifacts/issues/50)) ([24e25f9](https://github.com/leourbina/open-artifacts/commit/24e25f91ba8dba06109215a56863c032b7c201f3))
* **setup:** deploy, owner token, selftest, agent config (B16-3) ([#67](https://github.com/leourbina/open-artifacts/issues/67)) ([401a7e2](https://github.com/leourbina/open-artifacts/commit/401a7e2f3d8068455936282b6e86a69ebb19f5e6))
* **setup:** non-interactive --json, welcomeUrl, Access re-run skip (B16 follow-up) ([#70](https://github.com/leourbina/open-artifacts/issues/70)) ([47cb8d1](https://github.com/leourbina/open-artifacts/commit/47cb8d10fdd5b98f4684eba7eb0b8698f2ce47f9))
* **setup:** prereqs and resources steps (B16-1b) ([#51](https://github.com/leourbina/open-artifacts/issues/51)) ([7acb22e](https://github.com/leourbina/open-artifacts/commit/7acb22e9ed345f5ad25fbe89d37a1d6371fba3af))
* **shared:** API contract, ids, paths, protocol (F2) ([#7](https://github.com/leourbina/open-artifacts/issues/7)) ([2755a13](https://github.com/leourbina/open-artifacts/commit/2755a1367e804902daa93eb50082312b4556ee38))
* **shared:** nullable UserRef.email, paged versions, StorageSetBody (contract C1) ([#42](https://github.com/leourbina/open-artifacts/issues/42)) ([f903193](https://github.com/leourbina/open-artifacts/commit/f9031933d30e9d1bc0325d8eb325b2fd0243b901))
* **ui:** banner, empty state, app shell, nav item (D3) ([8f24a90](https://github.com/leourbina/open-artifacts/commit/8f24a9042fec35bcd8019df5f59672437f3e5ae3))
* **ui:** core components, part 1 (D3) ([1a32cdd](https://github.com/leourbina/open-artifacts/commit/1a32cdd1704426dc2de4bb31401a7129b5be0f98))
* **ui:** core components, part 1b (D3) ([ebcf425](https://github.com/leourbina/open-artifacts/commit/ebcf425efdf36c90c69da1b97af44b9d59f6fc5f))
* **ui:** design tokens (D2) ([c653074](https://github.com/leourbina/open-artifacts/commit/c653074c4093fffed0a0fb06adb2a6282a97c33d))
* **ui:** nullable email in Avatar and displayName ([9c724fd](https://github.com/leourbina/open-artifacts/commit/9c724fdaacd3b2cd22ff909fec51957434547755))
* **ui:** overlays — dialog, menu, tabs, toast (D3) ([83d05b8](https://github.com/leourbina/open-artifacts/commit/83d05b89f3f0db2fe88fbaa500cafe0dbf8dc77f))
* **ui:** toast action ([60d2a4b](https://github.com/leourbina/open-artifacts/commit/60d2a4bb72c341afe38192cc1f75e48639978114))


### Bug Fixes

* **dashboard:** M1 review — session expiry, signed URL freshness, a11y ([#85](https://github.com/leourbina/open-artifacts/issues/85)) ([3146350](https://github.com/leourbina/open-artifacts/commit/3146350d5c8de24a7e7e8f03ec3f317e737516d8))
* harden workspace scaffold checks and tool versions ([f79a5fe](https://github.com/leourbina/open-artifacts/commit/f79a5fe5a32dabe03f4498a0da88c987d6be9ee0))
* **landing:** fail typecheck when astro check silently skips ([038eafa](https://github.com/leourbina/open-artifacts/commit/038eafadd9855365cb2d7120c6f9e253c19a9e75))
* **landing:** single-quote MCP auth header in docs ([a226e51](https://github.com/leourbina/open-artifacts/commit/a226e51b30c7f4a6f8961136f93cbb3c079661d8))
* **server:** __Host- session cookie ([#82](https://github.com/leourbina/open-artifacts/issues/82)) ([bf06eaa](https://github.com/leourbina/open-artifacts/commit/bf06eaaaa39ed3e7428054d42b7e1be6e8b91e64))
* **server:** build @oa/shared before staging smoke ([#39](https://github.com/leourbina/open-artifacts/issues/39)) ([1d76593](https://github.com/leourbina/open-artifacts/commit/1d76593b11a29b6f0674728789f658837ece9840))
* **server:** per-version format, bounded version lists, path edge cases (M1) ([#74](https://github.com/leourbina/open-artifacts/issues/74)) ([6ac0d3b](https://github.com/leourbina/open-artifacts/commit/6ac0d3b2741ec47cdee3ab3b3e95839717f6e932))
* **server:** resilient OIDC state (TTL, per-attempt cookie, retry) ([#78](https://github.com/leourbina/open-artifacts/issues/78)) ([ea35373](https://github.com/leourbina/open-artifacts/commit/ea35373896c874632742d007a3902dc9d18b1bd5))
* **setup:** ignore EPIPE when a child exits before reading stdin ([#63](https://github.com/leourbina/open-artifacts/issues/63)) ([7dd5d92](https://github.com/leourbina/open-artifacts/commit/7dd5d92af1d5bd9cc14a14d0a71869292648a5ab))
* **setup:** valid JSON snippets and single-quoted header in agent-config ([#92](https://github.com/leourbina/open-artifacts/issues/92)) ([1a64eed](https://github.com/leourbina/open-artifacts/commit/1a64eed875329aff03f79ccf151835da47b2bcb9))
* **shared:** mocks 401 anonymous on authed routes (C1 follow-up) ([#47](https://github.com/leourbina/open-artifacts/issues/47)) ([6119700](https://github.com/leourbina/open-artifacts/commit/611970066b3cf49c4c7605806f8e0c0f88fffd91))
* staging Access policy allows everyone (spec 6.5) ([#35](https://github.com/leourbina/open-artifacts/issues/35)) ([8c9c7aa](https://github.com/leourbina/open-artifacts/commit/8c9c7aabbfe06cf2eed27359d3af2673779ecde5))
* **ui:** tabs without content add no tab stop ([bbe9da7](https://github.com/leourbina/open-artifacts/commit/bbe9da75b4f4c4f3ee17a3641c7a279d9821771d))
