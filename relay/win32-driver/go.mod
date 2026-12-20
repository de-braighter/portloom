module portloom.dev/relay-win32-driver

go 1.26

require portloom.dev/portloom-win32 v0.0.0

require (
	golang.org/x/sys v0.42.0 // indirect
	gopkg.in/yaml.v3 v3.0.1 // indirect
)

replace portloom.dev/portloom-win32 => ../../win32
