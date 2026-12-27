{
  description = "Pi extension that hands MCP server events to the agent";

  inputs.theor-project.url = "github:theoryzhenkov/repo.nix_project";

  outputs =
    { self, theor-project }:
    theor-project.lib.mkProject {
      inherit self;
      families = [
        "ts"
      ];
    };
}
