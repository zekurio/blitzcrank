{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.blitzcrank;
  stateDir = "/var/lib/blitzcrank";

  # The server module is optional here: it may not be imported at all when the
  # server runs on another machine.
  localMcp = lib.optional (config.services.blitzcrank-mcp.enable or false) "blitzcrank-mcp.service";

  isKeyName = name: builtins.match "[A-Z0-9_]+_API_KEY" name != null;
in
{
  options.services.blitzcrank = {
    enable = lib.mkEnableOption "blitzcrank, the agentic homelab helper for Fluxer";

    package = lib.mkOption {
      type = lib.types.package;
      description = "The blitzcrank package to run.";
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 8484;
      description = "Listen port for the health endpoint, GET /healthz.";
    };

    model = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "openai/gpt-6.3-astra:medium";
      description = ''
        Required model for runs as provider/model with an optional thinking suffix.
        There is no built-in model choice.
        Its provider authenticates with an API key from
        {option}`apiKeyFiles` or {option}`environmentFile`.
      '';
    };

    helperModel = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "openai/gpt-5.4-mini:off";
      description = ''
        Required chat model for small jobs outside a run, such as naming a
        Fluxer thread, as provider/model with an optional thinking suffix.
        There is no default. Thinking defaults to medium; ":off" suits these
        jobs. It authenticates like {option}`model`.
      '';
    };

    gateModel = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "anthropic/claude-haiku-5-5:high";
      description = ''
        Required chat model that reviews each destructive write a run makes
        before it runs, as provider/model with an optional thinking suffix.
        There is no default. It sees the conversation, the pending writes,
        and the server's preview of each, and holds any it cannot justify.
        It authenticates like {option}`model`.
      '';
    };

    language = lib.mkOption {
      type = lib.types.str;
      default = "German";
      description = "Fallback language for replies when no message of the reporter's shows one, and the language of the host's own notices.";
    };

    webSearch = lib.mkEnableOption "web search through the run model's provider";

    apiKeyFiles = lib.mkOption {
      type = lib.types.attrsOf lib.types.externalPath;
      default = { };
      example = {
        OPENAI_API_KEY = "/run/secrets/openai_api_key";
      };
      description = ''
        Files that each hold one API key, by the environment variable the key
        would otherwise come from. The name must end in _API_KEY. systemd
        reads the files as root and passes them on as credentials, so they
        need no access for the service user. A key set here must not be in
        {option}`environmentFile` as well. A changed file takes effect when
        the service restarts.
      '';
    };

    environmentFile = lib.mkOption {
      type = lib.types.nullOr lib.types.path;
      default = null;
      example = "/run/secrets/blitzcrank.env";
      description = ''
        Environment file with the host's secrets:
        FLUXER_BOT_TOKEN (required),
        BLITZCRANK_MCP_TOKEN (required; must be the same token as in
        the MCP server's environment file),
        and every API key that {option}`apiKeyFiles` does not name, such as
        OPENAI_API_KEY.

        Silo, Sonarr, Radarr, SABnzbd, and Prowlarr credentials do not belong here:
        only the MCP server holds them.
      '';
    };

    settings = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      example = {
        FLUXER_INSTANCE_URL = "https://chat.example.com";
        FLUXER_CHANNELS = "12345678901234567";
        FLUXER_ALLOWED_ROLES = "23456789012345678";
        FLUXER_TRIAGE_MODEL = "opencode/jev-1.13";
      };
      description = ''
        Extra non-secret environment variables. The Fluxer gateway reads its
        settings here: FLUXER_INSTANCE_URL, FLUXER_CHANNELS, at least one of
        FLUXER_ALLOWED_USERS, FLUXER_ALLOWED_ROLES, FLUXER_ADMIN_USERS, or
        FLUXER_ADMIN_ROLES, and FLUXER_TRIAGE_MODEL are required, and the
        service stops at startup without them. The triage provider's API key
        goes in {option}`apiKeyFiles` or {option}`environmentFile`.
      '';
    };

    mcpUrl = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "http://127.0.0.1:8485/mcp";
      description = ''
        Required MCP endpoint the host connects to at the start of every run.
        The server is configured independently with services.blitzcrank-mcp
        or runs on another machine. Use TLS or a private network outside
        loopback: the bearer token travels with every request.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    environment.systemPackages = [ cfg.package ];

    assertions = [
      {
        assertion = lib.all isKeyName (lib.attrNames cfg.apiKeyFiles);
        message = "services.blitzcrank.apiKeyFiles names must be environment variables that end in _API_KEY.";
      }
    ];

    systemd.services.blitzcrank = {
      description = "blitzcrank agentic homelab helper";
      wantedBy = [ "multi-user.target" ];
      # The host checks the server at startup and gives up after about 20
      # seconds, less than the server's unit may wait for its media mounts.
      # Ordering also stops the host first, so its runs drain while the server
      # still answers. Wants, not Requires: a server restart must not stop the
      # host.
      after = [ "network-online.target" ] ++ localMcp;
      wants = [ "network-online.target" ] ++ localMcp;

      environment = {
        BLITZCRANK_PORT = toString cfg.port;
        BLITZCRANK_MODEL = cfg.model;
        BLITZCRANK_HELPER_MODEL = cfg.helperModel;
        BLITZCRANK_GATE_MODEL = cfg.gateModel;
        BLITZCRANK_LANGUAGE = cfg.language;
        BLITZCRANK_DATA_DIR = stateDir;
        BLITZCRANK_WEB_SEARCH = lib.boolToString cfg.webSearch;
        BLITZCRANK_MCP_URL = cfg.mcpUrl;
      }
      # The host reads <NAME>_API_KEY_FILE; %d is the credentials directory.
      // lib.mapAttrs' (name: _: lib.nameValuePair "${name}_FILE" "%d/${name}") cfg.apiKeyFiles
      // cfg.settings;

      serviceConfig = {
        ExecStart = lib.getExe cfg.package;
        DynamicUser = true;
        StateDirectory = "blitzcrank";
        Restart = "on-failure";
        RestartSec = 10;

        # Hardening. The host reads no media and holds no Arr credentials.
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        NoNewPrivileges = true;
        RestrictSUIDSGID = true;
        ProtectKernelTunables = true;
        ProtectControlGroups = true;
        RestrictAddressFamilies = [
          "AF_INET"
          "AF_INET6"
          "AF_UNIX"
        ];
      }
      // lib.optionalAttrs (cfg.environmentFile != null) {
        EnvironmentFile = cfg.environmentFile;
      }
      // lib.optionalAttrs (cfg.apiKeyFiles != { }) {
        LoadCredential = lib.mapAttrsToList (name: file: "${name}:${file}") cfg.apiKeyFiles;
      };
    };
  };
}
