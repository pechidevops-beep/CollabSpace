# Java sandbox image for CollabSpace execution engine
# Pinned to specific Eclipse Temurin JDK 17 release on Ubuntu Jammy (no :latest)
FROM eclipse-temurin:17.0.10_7-jdk-jammy

WORKDIR /app

# Install curl to fetch common Java utility/JSON/testing libraries into /opt/java-libs
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && \
    mkdir -p /opt/java-libs && \
    curl -fsSL https://repo1.maven.org/maven2/com/google/code/gson/gson/2.11.0/gson-2.11.0.jar -o /opt/java-libs/gson-2.11.0.jar && \
    curl -fsSL https://repo1.maven.org/maven2/org/json/json/20240303/json-20240303.jar -o /opt/java-libs/json-20240303.jar && \
    curl -fsSL https://repo1.maven.org/maven2/org/apache/commons/commons-lang3/3.16.0/commons-lang3-3.16.0.jar -o /opt/java-libs/commons-lang3-3.16.0.jar && \
    chmod -R a+rX /opt/java-libs && \
    apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

# Create a non-root user for security
RUN groupadd -r sandbox && useradd -r -g sandbox -d /app -s /sbin/nologin sandbox

# Give sandbox user write access to /tmp only
RUN chmod 1777 /tmp

USER sandbox

CMD ["sh"]
